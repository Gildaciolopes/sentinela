import { describe, expect, it } from 'vitest';
import { alarmEventJobId, AlertPlanner } from '../src/alerts/planner.js';
import { dedupeRecipients, RecipientsService } from '../src/alerts/recipients.js';
import { dueReminder } from '../src/alerts/schedule.js';
import { ReminderSweep, type SweepSource } from '../src/alerts/sweeps.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { FakeMailQueue, FakePlannerStore, recipient, T1 } from './alert-fakes.js';

const MIN = 60_000;
const OPENED = new Date('2026-12-10T12:00:00Z');
const at = (minutes: number): Date => new Date(OPENED.getTime() + minutes * MIN);

describe('dedupeRecipients', () => {
  it('collapses the same e-mail, case-insensitively, to one recipient (user wins over employee)', () => {
    const out = dedupeRecipients([
      recipient('EMPLOYEE', 'e1', 'Ana@Fresh.example'),
      recipient('USER', 'u1', 'ana@fresh.example'),
      recipient('EMPLOYEE', 'e2', 'bruno@fresh.example'),
    ]);
    expect(out.map((r) => `${r.kind}:${r.id}`)).toEqual(['USER:u1', 'EMPLOYEE:e2']);
  });

  it('keeps the first of two users or two employees with one address, and drops blank e-mails', () => {
    const out = dedupeRecipients([
      recipient('EMPLOYEE', 'e1', 'x@x.test'),
      recipient('EMPLOYEE', 'e2', ' X@x.test '),
      recipient('EMPLOYEE', 'e3', ''),
    ]);
    expect(out.map((r) => r.id)).toEqual(['e1']);
  });
});

describe('RecipientsService.forSite', () => {
  it('asks for active owners, active admins assigned to the site, and the site employees, in one tenant', async () => {
    const calls: { user?: unknown; employee?: unknown } = {};
    const prisma = {
      client: {
        user: {
          findMany: (args: unknown) => {
            checkTenantScope('User', 'findMany', args);
            calls.user = args;
            return Promise.resolve([{ id: 'u1', email: 'o@x.test', name: 'Owner' }]);
          },
        },
        employee: {
          findMany: (args: unknown) => {
            checkTenantScope('Employee', 'findMany', args);
            calls.employee = args;
            return Promise.resolve([{ id: 'e1', email: 'e@x.test', name: 'Emp' }]);
          },
        },
      },
    } as unknown as PrismaService;
    const out = await new RecipientsService(prisma).forSite('t1', 'centro');
    expect(out.map((r) => r.id)).toEqual(['u1', 'e1']);
    expect(calls.user).toMatchObject({
      where: {
        tenantId: 't1',
        active: true,
        OR: [
          { role: 'OWNER' },
          { role: 'ADMIN', assignments: { some: { siteId: 'centro', tenantId: 't1' } } },
        ],
      },
    });
    expect(calls.employee).toMatchObject({
      where: { tenantId: 't1', sites: { some: { siteId: 'centro', tenantId: 't1' } } },
    });
  });
});

describe('alarm event planning', () => {
  function setup() {
    const store = new FakePlannerStore();
    store.addAlarm({ id: 'a1' });
    store.recipientsBySite.set(`${T1}/site-1`, [
      recipient('USER', 'owner'),
      recipient('USER', 'admin'),
      recipient('EMPLOYEE', 'ana'),
    ]);
    const queue = new FakeMailQueue();
    const planner = new AlertPlanner(store, queue, { reminderIntervalMin: 30, reminderMax: 3 });
    return { store, queue, planner };
  }

  it('creates one OPEN notification per recipient and queues one mail job each', async () => {
    const { store, queue, planner } = setup();
    expect(await planner.handleEvent({ type: 'opened', tenantId: T1, alarmId: 'a1' })).toBe(3);
    expect(store.rows.map((r) => [r.kind, r.sequence, r.recipientId])).toEqual([
      ['OPEN', 0, 'owner'],
      ['OPEN', 0, 'admin'],
      ['OPEN', 0, 'ana'],
    ]);
    expect(queue.jobs.size).toBe(3);
  });

  it('a re-delivered event creates no duplicate rows and no duplicate jobs', async () => {
    const { store, queue, planner } = setup();
    const job = { type: 'opened', tenantId: T1, alarmId: 'a1' } as const;
    await planner.handleEvent(job);
    expect(await planner.handleEvent(job)).toBe(0);
    await planner.handleEvent(job);
    expect(store.rows).toHaveLength(3);
    expect(queue.jobs.size).toBe(3);
  });

  it('a crash between creating rows and queueing mail is repaired by the next delivery', async () => {
    const { store, queue, planner } = setup();
    await store.createNotifications([
      {
        tenantId: T1,
        alarmId: 'a1',
        recipientKind: 'USER',
        recipientId: 'owner',
        email: 'owner@x.test',
        kind: 'OPEN',
        sequence: 0,
      },
    ]);
    await planner.handleEvent({ type: 'opened', tenantId: T1, alarmId: 'a1' });
    expect(queue.jobs.size).toBe(3); // the orphan row got its job too
    expect(store.rows).toHaveLength(3);
  });

  it('the close goes to the recipients of the moment, once; an alarm that is not closed yet is ignored', async () => {
    const { store, planner } = setup();
    await planner.handleEvent({ type: 'opened', tenantId: T1, alarmId: 'a1' });
    expect(await planner.handleEvent({ type: 'closed', tenantId: T1, alarmId: 'a1' })).toBe(0);
    store.addAlarm({ id: 'a1', state: 'CLOSED' });
    store.recipientsBySite.set(`${T1}/site-1`, [
      recipient('USER', 'owner'),
      recipient('USER', 'new'),
    ]);
    expect(await planner.handleEvent({ type: 'closed', tenantId: T1, alarmId: 'a1' })).toBe(2);
    expect(store.rows.filter((r) => r.kind === 'CLOSE').map((r) => r.recipientId)).toEqual([
      'owner',
      'new',
    ]);
  });

  it('an alarm of another tenant is never loaded', async () => {
    const { store, planner } = setup();
    expect(await planner.handleEvent({ type: 'opened', tenantId: 'tenant-b', alarmId: 'a1' })).toBe(
      0,
    );
    expect(store.rows).toHaveLength(0);
  });

  it('job ids are deterministic and free of ":"', () => {
    expect(alarmEventJobId('opened', 'a1')).toBe('open-a1');
    expect(alarmEventJobId('closed', 'a1')).toBe('close-a1');
  });
});

describe('reminder schedule', () => {
  it('reminder k is due exactly at k x interval, capped at the maximum', () => {
    const due = (min: number) => dueReminder(OPENED, at(min), 30, 3);
    expect(due(0)).toBe(0);
    expect(due(29.99)).toBe(0);
    expect(due(30)).toBe(1);
    expect(due(59)).toBe(1);
    expect(due(60)).toBe(2);
    expect(due(90)).toBe(3);
    expect(due(10_000)).toBe(3);
    expect(dueReminder(OPENED, at(100), 30, 0)).toBe(0);
    expect(dueReminder(OPENED, at(-5), 30, 3)).toBe(0);
  });

  function setup() {
    const store = new FakePlannerStore();
    store.addAlarm({ id: 'a1' });
    store.recipientsBySite.set(`${T1}/site-1`, [
      recipient('USER', 'owner'),
      recipient('EMPLOYEE', 'ana'),
    ]);
    const queue = new FakeMailQueue();
    const planner = new AlertPlanner(store, queue, { reminderIntervalMin: 30, reminderMax: 3 });
    return { store, queue, planner };
  }

  it('sends reminder 1, 2, 3 at their times and nothing after the maximum; repeated sweeps add nothing', async () => {
    const { store, planner } = setup();
    expect(await planner.remind(T1, 'a1', at(29))).toBe(0);
    expect(await planner.remind(T1, 'a1', at(30))).toBe(2);
    expect(await planner.remind(T1, 'a1', at(35))).toBe(0); // next sweep, same k
    expect(await planner.remind(T1, 'a1', at(60))).toBe(2);
    expect(await planner.remind(T1, 'a1', at(90))).toBe(2);
    expect(await planner.remind(T1, 'a1', at(120))).toBe(0);
    expect(await planner.remind(T1, 'a1', at(600))).toBe(0);
    expect([...new Set(store.rows.map((r) => r.sequence))]).toEqual([1, 2, 3]);
    expect(store.rows).toHaveLength(6);
  });

  it('after a long pause only the latest due reminder is sent, not a burst', async () => {
    const { store, planner } = setup();
    await planner.remind(T1, 'a1', at(95));
    expect(store.rows.map((r) => r.sequence)).toEqual([3, 3]);
  });

  it('an acknowledgement or a close stops reminders', async () => {
    const { store, planner } = setup();
    await planner.remind(T1, 'a1', at(30));
    store.addAlarm({ id: 'a1', ackedAt: at(40) });
    expect(await planner.remind(T1, 'a1', at(60))).toBe(0);
    store.addAlarm({ id: 'a1', state: 'CLOSED' });
    expect(await planner.remind(T1, 'a1', at(90))).toBe(0);
    expect(store.rows.every((r) => r.sequence === 1)).toBe(true);
  });
});

describe('ReminderSweep', () => {
  it('plans reminders for open unacknowledged alarms, recovers lost transitions and requeues stale rows', async () => {
    const store = new FakePlannerStore();
    store.addAlarm({ id: 'a1' });
    store.addAlarm({ id: 'lost', state: 'CLOSED' });
    store.recipientsBySite.set(`${T1}/site-1`, [recipient('USER', 'owner')]);
    const queue = new FakeMailQueue();
    const planner = new AlertPlanner(store, queue, { reminderIntervalMin: 30, reminderMax: 3 });
    const requeued: string[] = [];
    const source: SweepSource = {
      openUnacknowledged: () => Promise.resolve([{ id: 'a1', tenantId: T1, openedAt: OPENED }]),
      staleQueued: () => Promise.resolve([{ id: 'n-stale', tenantId: T1, kind: 'OPEN' }]),
      expireStale: () => Promise.resolve(0),
      openedWithoutNotification: () => Promise.resolve([]),
      closedWithoutNotification: () => Promise.resolve([{ id: 'lost', tenantId: T1 }]),
    };
    const q = { enqueue: (n: { id: string }) => (requeued.push(n.id), Promise.resolve()) };
    const sweep = new ReminderSweep(source, planner, q as never, {
      log: () => undefined,
      warn: () => undefined,
    });
    const out = await sweep.run(at(31));
    expect(out).toEqual({ reminders: 1, recovered: 1 });
    expect(requeued).toEqual(['n-stale']);
    expect(store.rows.map((r) => `${r.alarmId}:${r.kind}`).sort()).toEqual([
      'a1:REMINDER',
      'lost:CLOSE',
    ]);
  });

  it('expires QUEUED rows older than 6 hours and re-queues only the window, newest-first order left to the source', async () => {
    const planner = new AlertPlanner(new FakePlannerStore(), new FakeMailQueue(), {
      reminderIntervalMin: 30,
      reminderMax: 3,
    });
    const calls: { cutoff: Date; oldest: Date }[] = [];
    const expired: Date[] = [];
    const source: SweepSource = {
      openUnacknowledged: () => Promise.resolve([]),
      staleQueued: (cutoff, oldest) => {
        calls.push({ cutoff, oldest });
        return Promise.resolve([{ id: 'recent', tenantId: T1, kind: 'OPEN' }]);
      },
      expireStale: (oldest) => (expired.push(oldest), Promise.resolve(3)),
      openedWithoutNotification: () => Promise.resolve([]),
      closedWithoutNotification: () => Promise.resolve([]),
    };
    const requeued: string[] = [];
    const sweep = new ReminderSweep(
      source,
      planner,
      { enqueue: (n: { id: string }) => (requeued.push(n.id), Promise.resolve()) } as never,
      { log: () => undefined, warn: () => undefined },
    );
    const now = at(600);
    await sweep.run(now);
    const sixHoursAgo = new Date(now.getTime() - 6 * 3_600_000);
    expect(expired).toEqual([sixHoursAgo]);
    expect(calls[0]?.oldest).toEqual(sixHoursAgo);
    expect(calls[0]?.cutoff).toEqual(new Date(now.getTime() - 2 * MIN));
    expect(requeued).toEqual(['recent']);
  });

  it('one failing alarm does not stop the sweep', async () => {
    const store = new FakePlannerStore();
    store.addAlarm({ id: 'ok' });
    store.recipientsBySite.set(`${T1}/site-1`, [recipient('USER', 'owner')]);
    const planner = new AlertPlanner(store, new FakeMailQueue(), {
      reminderIntervalMin: 30,
      reminderMax: 3,
    });
    const warnings: string[] = [];
    const source: SweepSource = {
      openUnacknowledged: () =>
        Promise.resolve([
          { id: 'boom', tenantId: 'tenant-x', openedAt: OPENED },
          { id: 'ok', tenantId: T1, openedAt: OPENED },
        ]),
      staleQueued: () => Promise.resolve([]),
      expireStale: () => Promise.resolve(0),
      openedWithoutNotification: () => Promise.resolve([]),
      closedWithoutNotification: () => Promise.resolve([]),
    };
    const orig = store.loadAlarm.bind(store);
    store.loadAlarm = (t, id) =>
      id === 'boom' ? Promise.reject(new Error('db down')) : orig(t, id);
    const sweep = new ReminderSweep(source, planner, new FakeMailQueue(), {
      log: () => undefined,
      warn: (m) => warnings.push(m),
    });
    expect((await sweep.run(at(31))).reminders).toBe(1);
    expect(warnings[0]).toContain('boom');
  });
});
