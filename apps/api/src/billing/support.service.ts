import { Inject, Injectable, Logger } from '@nestjs/common';
import type { z } from 'zod';
import type { SupportRequestSchema } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { notFound } from '../common/api-error.js';
import { Throttle } from '../common/throttle.js';
import { CONFIG, type Config } from '../config.js';
import { PrismaService } from '../db/prisma.service.js';
import { MailerService } from '../notifications/mailer.service.js';

export const SUPPORT_PER_USER_HOUR = 5;
const HOUR_MS = 3_600_000;

const oneLine = (v: string): string => v.replace(/[\r\n]+/g, ' ');

/** The e-mail to the team. Plain text only; a header can never be injected through a field. */
export function buildSupportMail(i: {
  tenantName: string;
  userName: string;
  userEmail: string;
  subject: string;
  message: string;
}): { subject: string; text: string } {
  return {
    subject: `[Sentinela] Support request: ${oneLine(i.subject).slice(0, 100)}`,
    text: [
      `Account: ${oneLine(i.tenantName)}`,
      `From: ${oneLine(i.userName)} <${oneLine(i.userEmail)}>`,
      '',
      i.message,
    ].join('\n'),
  };
}

/** A hand-off to a human: stored (tenant-scoped) and e-mailed to LEADS_NOTIFY_EMAIL. */
@Injectable()
export class SupportService {
  private readonly logger = new Logger('SupportService');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MailerService) private readonly mailer: MailerService,
    @Inject(Throttle) private readonly throttle: Throttle,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async create(
    actor: Actor,
    input: z.infer<typeof SupportRequestSchema>,
  ): Promise<{ id: string; emailed: boolean }> {
    const tenantId = actor.tenantId;
    if (!tenantId || actor.role === 'PLATFORM') throw notFound();
    this.throttle.hit(`billing-support:${actor.userId}`, SUPPORT_PER_USER_HOUR, HOUR_MS);
    const row = await this.prisma.client.$transaction(async (tx) => {
      const created = await tx.supportRequest.create({
        data: { tenantId, userId: actor.userId, subject: input.subject, message: input.message },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'billing.support',
          entityType: 'SupportRequest',
          entityId: created.id,
        }),
      );
      return created;
    });
    let emailed = true;
    try {
      await this.mailer.sendMessage({
        to: this.config.leadsNotifyEmail,
        ...buildSupportMail({
          tenantName: actor.tenant?.name ?? tenantId,
          userName: actor.name,
          userEmail: actor.email,
          subject: input.subject,
          message: input.message,
        }),
      });
    } catch (error) {
      // Stored: the team can still find it. Say so instead of failing the request.
      emailed = false;
      this.logger.error(
        `support e-mail failed: ${error instanceof Error ? error.message : 'error'}`,
      );
    }
    return { id: row.id, emailed };
  }
}
