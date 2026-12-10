import type { MailBudget } from './mail-budget.js';
import type { Recipient } from './recipients.js';
import type { MailKind } from './schedule.js';
import type { MailContent } from './templates.js';

export type NotificationStatus = 'QUEUED' | 'SENT' | 'SKIPPED' | 'FAILED';

export interface NotificationRecord {
  id: string;
  tenantId: string;
  alarmId: string | null;
  /** WEEKLY only. */
  weeklyReportId?: string | null;
  recipientKind: Recipient['kind'];
  recipientId: string;
  email: string;
  kind: MailKind;
  sequence: number;
  digestDate: Date | null;
  status: NotificationStatus;
}

export interface MailSenderStore {
  find(tenantId: string, id: string): Promise<NotificationRecord | null>;
  /** Moves a QUEUED row to its final status; false when it was not QUEUED any more. */
  finish(
    tenantId: string,
    id: string,
    status: Exclude<NotificationStatus, 'QUEUED'>,
    reason: string | null,
    sentAt: Date | null,
  ): Promise<boolean>;
}

/** Builds the message of a notification, or says why it should not be sent any more. */
export interface MessageLoader {
  load(n: NotificationRecord, now: Date): Promise<{ content: MailContent } | { skip: string }>;
}

export interface MailTransport {
  sendMessage(message: { to: string } & MailContent): Promise<void>;
}

export interface SenderLogger {
  log(message: string): void;
  warn(message: string): void;
}

export type SendOutcome = 'sent' | 'skipped' | 'noop';

/**
 * The BullMQ `mail` consumer. A message is sent only while its notification is QUEUED; the daily
 * budget is reserved before sending and given back when sending fails or the message turns out to
 * be moot. SMTP errors are rethrown so BullMQ retries with backoff; on the last attempt the row
 * is marked FAILED. The rate limit (per minute) is the queue's limiter, not this class.
 */
export class MailSender {
  constructor(
    private readonly store: MailSenderStore,
    private readonly loader: MessageLoader,
    private readonly transport: MailTransport,
    private readonly budget: MailBudget,
    private readonly log: SenderLogger,
  ) {}

  async process(
    tenantId: string,
    notificationId: string,
    finalAttempt: boolean,
    now: Date = new Date(),
  ): Promise<SendOutcome> {
    const n = await this.store.find(tenantId, notificationId);
    if (!n || n.status !== 'QUEUED') return 'noop';
    let reason = 'load-error';
    try {
      return await this.deliver(n, now, (r) => void (reason = r));
    } catch (error) {
      // Any failure on the last attempt ends the row: a QUEUED row nobody will retry would only
      // be re-queued by the sweep forever.
      if (finalAttempt) {
        await this.store.finish(n.tenantId, n.id, 'FAILED', reason, null).catch(() => undefined);
        this.log.warn(`${n.kind} notification ${n.id} failed after the last attempt (${reason})`);
      }
      throw error;
    }
  }

  private async deliver(
    n: NotificationRecord,
    now: Date,
    stage: (reason: string) => void,
  ): Promise<SendOutcome> {
    stage('budget-error');
    const reservation = await this.budget.reserve(n.kind, now);
    if (!reservation.ok) {
      await this.skip(n, reservation.reason === 'cap' ? 'daily-cap' : 'budget', now);
      return 'skipped';
    }

    stage('load-error');
    let loaded: Awaited<ReturnType<MessageLoader['load']>>;
    try {
      loaded = await this.loader.load(n, now);
    } catch (error) {
      await this.budget.release(now);
      throw error;
    }
    if ('skip' in loaded) {
      await this.budget.release(now);
      await this.skip(n, loaded.skip, now);
      return 'skipped';
    }

    stage('smtp-error');
    try {
      await this.transport.sendMessage({ to: n.email, ...loaded.content });
    } catch (error) {
      await this.budget.release(now);
      throw error;
    }
    stage('store-error');
    await this.store.finish(n.tenantId, n.id, 'SENT', null, now);
    this.log.log(`${n.kind} e-mail sent (notification ${n.id})`);
    return 'sent';
  }

  private async skip(n: NotificationRecord, reason: string, now: Date): Promise<void> {
    await this.store.finish(n.tenantId, n.id, 'SKIPPED', reason, null);
    await this.budget.countSkip(n.kind, now).catch(() => undefined);
    this.log.warn(`${n.kind} e-mail skipped (${reason}), notification ${n.id}`);
  }
}
