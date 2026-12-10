import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ContactRequestSchema,
  WaitlistRequestSchema,
  type ContactRequest,
  type WaitlistRequest,
} from '@sentinela/schemas';
import type { Request } from 'express';
import { clientIp } from '../common/client-ip.js';
import { parse } from '../common/parse.js';
import { Throttle } from '../common/throttle.js';
import { CONFIG, type Config } from '../config.js';
import { MailerService } from '../notifications/mailer.service.js';
import { buildLeadConfirmation, buildLeadNotification } from './lead-mail.js';
import { hashIp, userAgentFamily } from './lead-privacy.js';
import { LeadsStore, type NewLead } from './leads.store.js';

export const LEADS_PER_MINUTE = 5;
export const LEADS_PER_DAY = 30;
const DAY_MS = 86_400_000;

type Fields = Omit<NewLead, 'ipHash' | 'userAgentFamily'>;
type Req = Pick<Request, 'headers'>;

/** Public form intake. Same `{ ok: true }` for new, repeated and honeypot submissions. */
@Injectable()
export class LeadsService {
  private readonly logger = new Logger(LeadsService.name);
  /** Counters for the operator (logged; no metrics endpoint yet). */
  readonly counters = { honeypot: 0, mailFailures: 0, stored: 0 };

  constructor(
    @Inject(LeadsStore) private readonly store: LeadsStore,
    @Inject(MailerService) private readonly mailer: MailerService,
    @Inject(Throttle) private readonly throttle: Throttle,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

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

  private async intake(
    req: Req,
    body: unknown,
    build: (body: unknown) => Fields,
  ): Promise<{ ok: true }> {
    const ip = clientIp(req);
    this.throttle.hit(`lead-min:${ip}`, LEADS_PER_MINUTE);
    this.throttle.hit(`lead-day:${ip}`, LEADS_PER_DAY, DAY_MS);

    // Checked before validation: the schema rejects a filled honeypot, and a bot must see success.
    const honeypot = (body as { website?: unknown } | null)?.website;
    if (typeof honeypot === 'string' && honeypot.length > 0) {
      this.counters.honeypot += 1;
      this.logger.warn(`honeypot filled (${this.counters.honeypot} so far), submission dropped`);
      return { ok: true };
    }

    const ua = req.headers['user-agent'];
    const lead: NewLead = {
      ...build(body),
      ipHash: hashIp(ip, this.config.leadsIpSalt),
      userAgentFamily: userAgentFamily(Array.isArray(ua) ? ua[0] : ua),
    };
    const { created } = await this.store.save(lead);
    this.counters.stored += 1;

    // A repeated waitlist sign-up sends nothing: no mail bombing of an address, no signal either way.
    if (created) await this.sendMails(lead);
    return { ok: true };
  }

  /** The lead is already stored; a mail failure is logged and counted, never surfaced. */
  private async sendMails(lead: NewLead): Promise<void> {
    const messages = [
      { to: this.config.leadsNotifyEmail, ...buildLeadNotification(lead) },
      { to: lead.email, ...buildLeadConfirmation(lead) },
    ];
    for (const message of messages) {
      try {
        await this.mailer.sendMessage(message);
      } catch {
        this.counters.mailFailures += 1;
        this.logger.error(`lead e-mail failed (${this.counters.mailFailures} so far)`);
      }
    }
  }
}
