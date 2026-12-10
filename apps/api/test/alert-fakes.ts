import type {
  MailQueuePort,
  NewNotification,
  PlannerAlarm,
  PlannerStore,
  QueuedNotification,
} from '../src/alerts/planner.js';
import type { Recipient } from '../src/alerts/recipients.js';

export const T1 = 'tenant-a';

export const recipient = (
  kind: Recipient['kind'],
  id: string,
  email = `${id}@x.test`,
): Recipient => ({
  kind,
  id,
  email,
  name: id,
});

/** In-memory planner store with the same unique key as the database. */
export class FakePlannerStore implements PlannerStore {
  alarms = new Map<string, PlannerAlarm>();
  recipientsBySite = new Map<string, Recipient[]>();
  rows: (NewNotification & { id: string; status: 'QUEUED' | 'SENT' })[] = [];
  private n = 0;

  addAlarm(a: Partial<PlannerAlarm> & { id: string }): PlannerAlarm {
    const alarm: PlannerAlarm = {
      tenantId: T1,
      siteId: 'site-1',
      state: 'OPEN',
      openedAt: new Date('2026-12-10T12:00:00Z'),
      ackedAt: null,
      ...a,
    };
    this.alarms.set(`${alarm.tenantId}/${alarm.id}`, alarm);
    return alarm;
  }

  loadAlarm(tenantId: string, alarmId: string): Promise<PlannerAlarm | null> {
    return Promise.resolve(this.alarms.get(`${tenantId}/${alarmId}`) ?? null);
  }

  recipients(tenantId: string, siteId: string): Promise<Recipient[]> {
    return Promise.resolve(this.recipientsBySite.get(`${tenantId}/${siteId}`) ?? []);
  }

  createNotifications(rows: NewNotification[]): Promise<QueuedNotification[]> {
    const created: QueuedNotification[] = [];
    for (const r of rows) {
      const exists = this.rows.some(
        (x) =>
          x.alarmId === r.alarmId &&
          x.recipientKind === r.recipientKind &&
          x.recipientId === r.recipientId &&
          x.kind === r.kind &&
          x.sequence === r.sequence,
      );
      if (exists) continue;
      const id = `n${++this.n}`;
      this.rows.push({ ...r, id, status: 'QUEUED' });
      created.push({ id, tenantId: r.tenantId, kind: r.kind });
    }
    return Promise.resolve(created);
  }

  queuedFor(
    tenantId: string,
    alarmId: string,
    kind: NewNotification['kind'],
    sequence: number,
  ): Promise<QueuedNotification[]> {
    return Promise.resolve(
      this.rows
        .filter(
          (r) =>
            r.tenantId === tenantId &&
            r.alarmId === alarmId &&
            r.kind === kind &&
            r.sequence === sequence &&
            r.status === 'QUEUED',
        )
        .map((r) => ({ id: r.id, tenantId: r.tenantId, kind: r.kind })),
    );
  }
}

/** Queue with the BullMQ rule that matters here: the same job id is added once. */
export class FakeMailQueue implements MailQueuePort {
  jobs = new Map<string, QueuedNotification>();
  enqueue(n: QueuedNotification): Promise<void> {
    if (!this.jobs.has(n.id)) this.jobs.set(n.id, n);
    return Promise.resolve();
  }
}
