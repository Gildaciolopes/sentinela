import type { Recipient } from './recipients.js';
import { dueReminder, type MailKind } from './schedule.js';

export type AlarmEventType = 'opened' | 'closed';

/** Payload of an `alarm-events` job. Ids only; the consumer reads the rows it needs. */
export interface AlarmEventJob {
  type: AlarmEventType;
  tenantId: string;
  alarmId: string;
}

/** Deterministic job id: queueing the same transition twice is one job. `:` is not allowed by BullMQ. */
export const alarmEventJobId = (type: AlarmEventType, alarmId: string): string =>
  `${type === 'opened' ? 'open' : 'close'}-${alarmId}`;

export interface PlannerAlarm {
  id: string;
  tenantId: string;
  siteId: string;
  state: 'OPEN' | 'CLOSED';
  openedAt: Date;
  ackedAt: Date | null;
}

export interface NewNotification {
  tenantId: string;
  alarmId: string;
  recipientKind: Recipient['kind'];
  recipientId: string;
  email: string;
  kind: Exclude<MailKind, 'DIGEST' | 'WEEKLY'>;
  sequence: number;
}

export interface QueuedNotification {
  id: string;
  tenantId: string;
  kind: MailKind;
}

/** Storage the planner needs; the Prisma implementation scopes every call to `tenantId`. */
export interface PlannerStore {
  loadAlarm(tenantId: string, alarmId: string): Promise<PlannerAlarm | null>;
  recipients(tenantId: string, siteId: string): Promise<Recipient[]>;
  /** Inserts the rows that do not exist yet (the unique constraint decides); returns only those. */
  createNotifications(rows: NewNotification[]): Promise<QueuedNotification[]>;
  /** Rows of this transition still QUEUED: created now or left behind by a crashed run. */
  queuedFor(
    tenantId: string,
    alarmId: string,
    kind: NewNotification['kind'],
    sequence: number,
  ): Promise<QueuedNotification[]>;
}

export interface MailQueuePort {
  enqueue(n: QueuedNotification): Promise<void>;
}

export interface PlannerOptions {
  reminderIntervalMin: number;
  reminderMax: number;
}

/**
 * Turns alarm transitions into notification rows and mail jobs. Everything is idempotent:
 * the notification rows are unique per (alarm, recipient, kind, sequence), the mail job id is the
 * notification id, so a re-processed event, a restarted worker or a duplicate sweep sends nothing twice.
 */
export class AlertPlanner {
  constructor(
    private readonly store: PlannerStore,
    private readonly queue: MailQueuePort,
    private readonly options: PlannerOptions,
  ) {}

  /** `alarm-events` consumer. Returns the number of notifications created by this call. */
  async handleEvent(job: AlarmEventJob): Promise<number> {
    const alarm = await this.store.loadAlarm(job.tenantId, job.alarmId);
    if (!alarm) return 0;
    if (job.type === 'closed' && alarm.state !== 'CLOSED') return 0;
    return this.plan(alarm, job.type === 'opened' ? 'OPEN' : 'CLOSE', 0);
  }

  /**
   * Reminder sweep for one open alarm: the reminder due now (see {@link dueReminder}), if any.
   * An acknowledged or closed alarm gets none. Re-checks the alarm under its tenant first, so an
   * acknowledgement that landed after the sweep listed it still stops the reminder.
   */
  async remind(tenantId: string, alarmId: string, now: Date): Promise<number> {
    const alarm = await this.store.loadAlarm(tenantId, alarmId);
    if (!alarm || alarm.state !== 'OPEN' || alarm.ackedAt !== null) return 0;
    const k = dueReminder(
      alarm.openedAt,
      now,
      this.options.reminderIntervalMin,
      this.options.reminderMax,
    );
    if (k < 1) return 0;
    return this.plan(alarm, 'REMINDER', k);
  }

  private async plan(
    alarm: PlannerAlarm,
    kind: NewNotification['kind'],
    sequence: number,
  ): Promise<number> {
    const recipients = await this.store.recipients(alarm.tenantId, alarm.siteId);
    const created = await this.store.createNotifications(
      recipients.map((r) => ({
        tenantId: alarm.tenantId,
        alarmId: alarm.id,
        recipientKind: r.kind,
        recipientId: r.id,
        email: r.email,
        kind,
        sequence,
      })),
    );
    // Includes rows a crashed earlier run created but never queued; job ids make this idempotent.
    const queued = await this.store.queuedFor(alarm.tenantId, alarm.id, kind, sequence);
    for (const n of queued) await this.queue.enqueue(n);
    return created.length;
  }
}
