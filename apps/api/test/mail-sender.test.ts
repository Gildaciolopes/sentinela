import { describe, expect, it } from 'vitest';
import { decide, MemoryMailBudget } from '../src/alerts/mail-budget.js';
import {
  MailSender,
  type MailSenderStore,
  type MessageLoader,
  type NotificationRecord,
} from '../src/alerts/mail-sender.js';
import { dailyLimitFor, MAIL_PRIORITY, utcDay, type MailKind } from '../src/alerts/schedule.js';

const NOW = new Date('2026-12-10T15:00:00Z');

function record(
  id: string,
  kind: MailKind,
  over: Partial<NotificationRecord> = {},
): NotificationRecord {
  return {
    id,
    tenantId: 't1',
    alarmId: 'a1',
    recipientKind: 'USER',
    recipientId: 'u1',
    email: `${id}@x.test`,
    kind,
    sequence: 0,
    digestDate: null,
    status: 'QUEUED',
    ...over,
  };
}

function setup(cap: number, rows: NotificationRecord[]) {
  const finished: { id: string; status: string; reason: string | null }[] = [];
  const sent: string[] = [];
  const store: MailSenderStore = {
    find: (t, id) => Promise.resolve(rows.find((r) => r.id === id && r.tenantId === t) ?? null),
    finish: (_t, id, status, reason) => {
      const row = rows.find((r) => r.id === id);
      if (!row || row.status !== 'QUEUED') return Promise.resolve(false);
      row.status = status;
      finished.push({ id, status, reason });
      return Promise.resolve(true);
    },
  };
  const loader: MessageLoader = {
    load: () => Promise.resolve({ content: { subject: 's', text: 't', html: 'h' } }),
  };
  const state = { fail: false };
  const transport = {
    sendMessage: (m: { to: string }) => {
      if (state.fail) return Promise.reject(new Error('smtp down'));
      sent.push(m.to);
      return Promise.resolve();
    },
  };
  const budget = new MemoryMailBudget(cap);
  const log = { log: () => undefined, warn: () => undefined };
  return {
    sender: new MailSender(store, loader, transport, budget, log),
    finished,
    sent,
    budget,
    state,
    rows,
  };
}

describe('mail budget rules', () => {
  it('limits: OPEN and CLOSE until the cap, REMINDER and DIGEST until 90% of it', () => {
    expect(dailyLimitFor('OPEN', 450)).toBe(450);
    expect(dailyLimitFor('CLOSE', 450)).toBe(450);
    expect(dailyLimitFor('REMINDER', 450)).toBe(405);
    expect(dailyLimitFor('DIGEST', 450)).toBe(405);
    expect(dailyLimitFor('REMINDER', 10)).toBe(9);
  });

  it('decide: boundaries at 90% and at the cap', () => {
    expect(decide('REMINDER', 8, 10)).toEqual({ ok: true });
    expect(decide('REMINDER', 9, 10)).toEqual({ ok: false, reason: 'budget' });
    expect(decide('OPEN', 9, 10)).toEqual({ ok: true });
    expect(decide('OPEN', 10, 10)).toEqual({ ok: false, reason: 'cap' });
    expect(decide('CLOSE', 10, 10)).toEqual({ ok: false, reason: 'cap' });
    expect(decide('DIGEST', 10, 10)).toEqual({ ok: false, reason: 'cap' });
  });

  it('priority: OPEN > CLOSE > REMINDER > DIGEST (lower number first)', () => {
    const order = (['DIGEST', 'REMINDER', 'CLOSE', 'OPEN'] as MailKind[]).sort(
      (a, b) => MAIL_PRIORITY[a] - MAIL_PRIORITY[b],
    );
    expect(order).toEqual(['OPEN', 'CLOSE', 'REMINDER', 'DIGEST']);
  });

  it('the weekly AI report is as optional as a digest', () => {
    expect(MAIL_PRIORITY.WEEKLY).toBe(MAIL_PRIORITY.DIGEST);
    expect(dailyLimitFor('WEEKLY', 450)).toBe(405);
  });

  it('the day key is the UTC date', () => {
    expect(utcDay(new Date('2026-12-10T23:59:59-03:00'))).toBe('2026-12-11');
  });
});

describe('MailSender', () => {
  it('sends a queued notification and marks it SENT', async () => {
    const t = setup(10, [record('n1', 'OPEN')]);
    expect(await t.sender.process('t1', 'n1', false, NOW)).toBe('sent');
    expect(t.sent).toEqual(['n1@x.test']);
    expect(t.finished).toEqual([{ id: 'n1', status: 'SENT', reason: null }]);
  });

  it('never sends twice: a job for a notification that is not QUEUED is a no-op', async () => {
    const t = setup(10, [record('n1', 'OPEN')]);
    await t.sender.process('t1', 'n1', false, NOW);
    expect(await t.sender.process('t1', 'n1', false, NOW)).toBe('noop');
    expect(t.sent).toHaveLength(1);
  });

  it('a job whose tenant does not match the row finds nothing', async () => {
    const t = setup(10, [record('n1', 'OPEN')]);
    expect(await t.sender.process('other-tenant', 'n1', false, NOW)).toBe('noop');
    expect(t.sent).toHaveLength(0);
  });

  it('from 90% of the cap reminders and digests are SKIPPED (budget) while OPEN and CLOSE still go out', async () => {
    const rows = [
      ...Array.from({ length: 9 }, (_, i) => record(`o${i}`, 'OPEN')),
      record('r1', 'REMINDER', { sequence: 1 }),
      record('d1', 'DIGEST', { alarmId: null }),
      record('c1', 'CLOSE'),
    ];
    const t = setup(10, rows);
    for (let i = 0; i < 9; i++) await t.sender.process('t1', `o${i}`, false, NOW);
    expect(await t.sender.process('t1', 'r1', false, NOW)).toBe('skipped');
    expect(await t.sender.process('t1', 'd1', false, NOW)).toBe('skipped');
    expect(await t.sender.process('t1', 'c1', false, NOW)).toBe('sent'); // the 10th and last
    const skipped = t.finished.filter((f) => f.status === 'SKIPPED');
    expect(skipped.map((s) => [s.id, s.reason])).toEqual([
      ['r1', 'budget'],
      ['d1', 'budget'],
    ]);
    expect(t.budget.skipped.get(`${utcDay(NOW)}:REMINDER`)).toBe(1);
  });

  it('at the cap everything is SKIPPED (daily-cap), OPEN included', async () => {
    const rows = [
      ...Array.from({ length: 10 }, (_, i) => record(`o${i}`, 'OPEN')),
      record('late', 'OPEN'),
      record('close', 'CLOSE'),
    ];
    const t = setup(10, rows);
    for (let i = 0; i < 10; i++) await t.sender.process('t1', `o${i}`, false, NOW);
    expect(await t.sender.process('t1', 'late', false, NOW)).toBe('skipped');
    expect(await t.sender.process('t1', 'close', false, NOW)).toBe('skipped');
    expect(t.finished.filter((f) => f.reason === 'daily-cap').map((f) => f.id)).toEqual([
      'late',
      'close',
    ]);
    expect(t.sent).toHaveLength(10);
  });

  it('the counter is per UTC day: a new day starts at zero', async () => {
    const t = setup(1, [record('a', 'OPEN'), record('b', 'OPEN')]);
    await t.sender.process('t1', 'a', false, NOW);
    expect(await t.sender.process('t1', 'b', false, new Date('2026-12-11T00:00:01Z'))).toBe('sent');
  });

  it('an SMTP error rethrows (BullMQ retries), keeps the row QUEUED and gives the budget back', async () => {
    const t = setup(10, [record('n1', 'OPEN')]);
    t.state.fail = true;
    await expect(t.sender.process('t1', 'n1', false, NOW)).rejects.toThrow('smtp down');
    expect(t.rows[0]?.status).toBe('QUEUED');
    expect(t.budget.sent.get(utcDay(NOW))).toBe(0);
    t.state.fail = false;
    expect(await t.sender.process('t1', 'n1', true, NOW)).toBe('sent');
  });

  it('after the last attempt the row is FAILED', async () => {
    const t = setup(10, [record('n1', 'OPEN')]);
    t.state.fail = true;
    await expect(t.sender.process('t1', 'n1', true, NOW)).rejects.toThrow();
    expect(t.finished).toEqual([{ id: 'n1', status: 'FAILED', reason: 'smtp-error' }]);
  });

  it('on the last attempt any error ends in FAILED with a reason, not only SMTP', async () => {
    const load = setup(10, [record('n1', 'OPEN')]);
    const failing = (over: Partial<MessageLoader>, budget = load.budget) => {
      const store: MailSenderStore = {
        find: (_t, id) => Promise.resolve(load.rows.find((r) => r.id === id) ?? null),
        finish: (_t, id, status, reason) => {
          load.finished.push({ id, status, reason });
          return Promise.resolve(true);
        },
      };
      return new MailSender(
        store,
        {
          load: () => Promise.resolve({ content: { subject: 's', text: 't', html: 'h' } }),
          ...over,
        },
        { sendMessage: () => Promise.resolve() },
        budget,
        { log: () => undefined, warn: () => undefined },
      );
    };
    const loadFails = failing({ load: () => Promise.reject(new Error('db')) });
    await expect(loadFails.process('t1', 'n1', true, NOW)).rejects.toThrow('db');
    expect(load.finished.at(-1)).toEqual({ id: 'n1', status: 'FAILED', reason: 'load-error' });

    // not the last attempt: stays QUEUED for the retry
    const before = load.finished.length;
    await expect(loadFails.process('t1', 'n1', false, NOW)).rejects.toThrow('db');
    expect(load.finished).toHaveLength(before);

    const brokenBudget = Object.assign(Object.create(load.budget) as typeof load.budget, {
      reserve: () => Promise.reject(new Error('redis')),
    });
    const budgetFails = failing({}, brokenBudget);
    await expect(budgetFails.process('t1', 'n1', true, NOW)).rejects.toThrow('redis');
    expect(load.finished.at(-1)).toEqual({ id: 'n1', status: 'FAILED', reason: 'budget-error' });
  });

  it('a message that turned moot (e.g. the alarm was acknowledged) is SKIPPED and does not use the budget', async () => {
    const t = setup(10, [record('r1', 'REMINDER', { sequence: 1 })]);
    const rows = t.rows;
    const store: MailSenderStore = {
      find: (_t, id) => Promise.resolve(rows.find((r) => r.id === id) ?? null),
      finish: (_t, id, status, reason) => {
        t.finished.push({ id, status, reason });
        return Promise.resolve(true);
      },
    };
    const sender = new MailSender(
      store,
      { load: () => Promise.resolve({ skip: 'acknowledged' }) },
      { sendMessage: () => Promise.resolve() },
      t.budget,
      { log: () => undefined, warn: () => undefined },
    );
    expect(await sender.process('t1', 'r1', false, NOW)).toBe('skipped');
    expect(t.finished[0]).toEqual({ id: 'r1', status: 'SKIPPED', reason: 'acknowledged' });
    expect(t.budget.sent.get(utcDay(NOW))).toBe(0);
  });
});
