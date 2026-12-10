import type { AlertPlanner, MailQueuePort } from './planner.js';
import type { OpenAlarmRef, QueuedRef, TransitionRef } from './sweep-directory.js';

export interface SweepSource {
  openUnacknowledged(): Promise<OpenAlarmRef[]>;
  /** QUEUED rows created between `oldest` and `cutoff`, newest first. */
  staleQueued(cutoff: Date, oldest: Date): Promise<QueuedRef[]>;
  /** Marks QUEUED rows created before `oldest` as SKIPPED (reason `stale`); returns how many. */
  expireStale(oldest: Date): Promise<number>;
  openedWithoutNotification(since: Date, before: Date): Promise<TransitionRef[]>;
  closedWithoutNotification(since: Date, before: Date): Promise<TransitionRef[]>;
}

export interface SweepLogger {
  log(message: string): void;
  warn(message: string): void;
}

/** A notification still QUEUED after this long has probably lost its mail job. */
export const STALE_QUEUED_MS = 2 * 60_000;
/**
 * A QUEUED row older than this is not re-queued: an alert that late is noise, so it is SKIPPED
 * (`stale`). It also keeps old rows from starving new ones in the sweep's bounded batch.
 */
export const STALE_QUEUED_MAX_AGE_MS = 6 * 3_600_000;
/** Recovery looks back this far for transitions whose `alarm-events` job never ran. */
export const RECOVERY_WINDOW_MS = 30 * 60_000;
/** Fresh transitions are left to the normal path for this long before recovery looks at them. */
export const RECOVERY_GRACE_MS = 60_000;

/**
 * The 5-minute sweep: reminders for open unacknowledged alarms, plus recovery of anything the
 * event path dropped (a queue entry lost between the database commit and Redis, a crash between
 * creating a notification and queueing its mail). Every step is idempotent.
 */
export class ReminderSweep {
  constructor(
    private readonly source: SweepSource,
    private readonly planner: AlertPlanner,
    private readonly queue: MailQueuePort,
    private readonly log: SweepLogger,
  ) {}

  async run(now: Date = new Date()): Promise<{ reminders: number; recovered: number }> {
    let reminders = 0;
    let recovered = 0;

    for (const alarm of await this.source.openUnacknowledged()) {
      try {
        reminders += await this.planner.remind(alarm.tenantId, alarm.id, now);
      } catch (error) {
        this.warn('reminder', alarm.id, error);
      }
    }

    const since = new Date(now.getTime() - RECOVERY_WINDOW_MS);
    const before = new Date(now.getTime() - RECOVERY_GRACE_MS);
    const lost = [
      ...(await this.source.openedWithoutNotification(since, before)).map((a) => ({
        ...a,
        type: 'opened' as const,
      })),
      ...(await this.source.closedWithoutNotification(since, before)).map((a) => ({
        ...a,
        type: 'closed' as const,
      })),
    ];
    for (const a of lost) {
      try {
        recovered += await this.planner.handleEvent({
          type: a.type,
          tenantId: a.tenantId,
          alarmId: a.id,
        });
      } catch (error) {
        this.warn('recovery', a.id, error);
      }
    }

    const oldest = new Date(now.getTime() - STALE_QUEUED_MAX_AGE_MS);
    try {
      const expired = await this.source.expireStale(oldest);
      if (expired > 0) this.log.warn(`sweep: ${expired} queued notification(s) expired (stale)`);
    } catch (error) {
      this.warn('expire', 'stale', error);
    }
    for (const n of await this.source.staleQueued(
      new Date(now.getTime() - STALE_QUEUED_MS),
      oldest,
    )) {
      try {
        await this.queue.enqueue(n); // same job id as before: a no-op while the job still exists
      } catch (error) {
        this.warn('requeue', n.id, error);
      }
    }

    if (reminders > 0 || recovered > 0) {
      this.log.log(
        `sweep: ${reminders} reminder(s) planned, ${recovered} recovered notification(s)`,
      );
    }
    return { reminders, recovered };
  }

  private warn(what: string, id: string, error: unknown): void {
    this.log.warn(`${what} failed for ${id}: ${error instanceof Error ? error.message : 'error'}`);
  }
}
