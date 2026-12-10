import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ContactRequestSchema,
  HONEYPOT_FIELD,
  WaitlistConfirmSchema,
  WaitlistRequestSchema,
  type ContactRequest,
  type WaitlistRequest,
} from '@sentinela/schemas';
import { createHash, randomBytes } from 'node:crypto';
import type { Request } from 'express';
import { notFound, rateLimited } from '../common/api-error.js';
import { clientIp, ipKey } from '../common/client-ip.js';
import { parse } from '../common/parse.js';
import { Throttle } from '../common/throttle.js';
import { CONFIG, type Config } from '../config.js';
import { MailerService } from '../notifications/mailer.service.js';
import { buildLeadNotification, buildWaitlistConfirmation, confirmationLink } from './lead-mail.js';
import { hashIp, userAgentFamily } from './lead-privacy.js';
import { CONFIRMATION_TTL_MS, DAY_MS, LeadsStore, type NewLead } from './leads.store.js';

export const LEADS_PER_MINUTE = 5;
/** Leads one pseudonymised address may store per rolling 24 hours (counted from the Lead rows). */
export const LEADS_PER_DAY = 30;
const CONFIRM_PER_MINUTE = 20;

type Fields = Omit<
  NewLead,
  | 'ipHash'
  | 'userAgentFamily'
  | 'confirmationTokenHash'
  | 'confirmationExpiresAt'
  | 'lastConfirmationSentAt'
>;
type Req = Pick<Request, 'headers'>;

export const hashToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

/**
 * Public form intake. Same `{ ok: true }` for new, repeated and honeypot submissions, and the
 * response never waits for e-mail: notifications and confirmations go out after it.
 */
@Injectable()
export class LeadsService {
  private readonly logger = new Logger(LeadsService.name);
  /** Counters for the operator (logged; no metrics endpoint yet). */
  readonly counters = { honeypot: 0, mailFailures: 0, stored: 0, confirmed: 0 };
  private readonly pending = new Set<Promise<void>>();

  constructor(
    @Inject(LeadsStore) private readonly store: LeadsStore,
    @Inject(MailerService) private readonly mailer: MailerService,
    @Inject(Throttle) private readonly throttle: Throttle,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Resolves when every background e-mail started so far has finished (tests, graceful stop). */
  async flush(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  waitlist(req: Req, body: unknown): Promise<{ ok: true }> {
    return this.intake(req, body, (b) => {
      const d: WaitlistRequest = parse(WaitlistRequestSchema, b);
      return {
        kind: 'WAITLIST',
        name: d.name,
        email: d.email,
        businessType: d.businessType,
        units: d.units,
        city: d.city || null,
        message: null,
        locale: d.locale,
        consentVersion: d.consentVersion,
      };
    });
  }

  contact(req: Req, body: unknown): Promise<{ ok: true }> {
    return this.intake(req, body, (b) => {
      const d: ContactRequest = parse(ContactRequestSchema, b);
      return {
        kind: 'CONTACT',
        name: d.name,
        email: d.email,
        businessType: null,
        units: null,
        city: null,
        message: d.message,
        locale: d.locale,
        consentVersion: d.consentVersion,
      };
    });
  }

  /** The confirmation page's button. Only here does an address become confirmed. */
  async confirm(req: Req, body: unknown): Promise<{ ok: true }> {
    this.throttle.hit(`lead-confirm:${ipKey(clientIp(req))}`, CONFIRM_PER_MINUTE);
    const { token } = parse(WaitlistConfirmSchema, body);
    if (!(await this.store.confirm(hashToken(token)))) throw notFound('Invalid or expired link');
    this.counters.confirmed += 1;
    return { ok: true };
  }

  private async intake(
    req: Req,
    body: unknown,
    build: (body: unknown) => Fields,
  ): Promise<{ ok: true }> {
    const ip = clientIp(req);
    const ua = req.headers['user-agent'];
    const family = userAgentFamily(Array.isArray(ua) ? ua[0] : ua);
    this.throttle.hit(`lead-min:${ipKey(ip)}`, LEADS_PER_MINUTE);

    // Checked before validation: the schema rejects a filled honeypot, and a bot must see success.
    const honeypot = (body as Record<string, unknown> | null)?.[HONEYPOT_FIELD];
    if (typeof honeypot === 'string' && honeypot.length > 0) {
      this.counters.honeypot += 1;
      this.logger.warn(
        `honeypot filled (ua=${family}, ${this.counters.honeypot} so far), submission dropped`,
      );
      return { ok: true };
    }

    const fields = build(body);
    const ipHash = hashIp(ip, this.config.leadsIpSalt);
    const since = new Date(Date.now() - DAY_MS);
    if ((await this.store.countByIpHashSince(ipHash, since)) >= LEADS_PER_DAY) throw rateLimited();

    const waitlist = fields.kind === 'WAITLIST';
    const token = waitlist ? randomBytes(32).toString('base64url') : null;
    const now = new Date();
    const lead: NewLead = {
      ...fields,
      ipHash,
      userAgentFamily: family,
      ...(token
        ? {
            confirmationTokenHash: hashToken(token),
            confirmationExpiresAt: new Date(now.getTime() + CONFIRMATION_TTL_MS),
            lastConfirmationSentAt: now,
          }
        : {}),
    };
    const { created } = await this.store.save(lead);
    this.counters.stored += 1;

    // After the response is decided: nothing below changes it, so a new and a repeated address
    // look the same from outside, in content and in timing.
    this.background(async () => {
      if (created) {
        await this.send({ to: this.config.leadsNotifyEmail, ...buildLeadNotification(lead) });
        if (token) await this.sendConfirmation(lead, token);
      } else if (token) {
        // A repeat for a pending address may re-send the link, at most once per 24 h per address.
        const fresh = randomBytes(32).toString('base64url');
        if (await this.store.claimConfirmation(lead.email, hashToken(fresh))) {
          await this.sendConfirmation(lead, fresh);
        }
      }
    });
    return { ok: true };
  }

  private sendConfirmation(lead: Fields, token: string): Promise<void> {
    const link = confirmationLink(this.config.webUrl, lead.locale, token);
    return this.send({ to: lead.email, ...buildWaitlistConfirmation(lead.locale, link) });
  }

  /** The lead is already stored; a mail failure is logged and counted, never surfaced. */
  private async send(message: Parameters<MailerService['sendMessage']>[0]): Promise<void> {
    try {
      await this.mailer.sendMessage(message);
    } catch {
      this.counters.mailFailures += 1;
      this.logger.error(`lead e-mail failed (${this.counters.mailFailures} so far)`);
    }
  }

  private background(task: () => Promise<void>): void {
    const run = task()
      .catch((error: unknown) => {
        this.counters.mailFailures += 1;
        this.logger.error(
          `lead follow-up failed: ${error instanceof Error ? error.message : 'error'}`,
        );
      })
      .finally(() => this.pending.delete(run));
    this.pending.add(run);
  }
}
