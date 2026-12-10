import { describe, expect, it, vi } from 'vitest';
import { AckLinksService } from '../src/alarms/ack-links.service.js';
import { MailSender, type NotificationRecord } from '../src/alerts/mail-sender.js';
import { MemoryMailBudget } from '../src/alerts/mail-budget.js';
import { PrismaMessageLoader } from '../src/alerts/prisma-mail.js';
import { hashToken } from '../src/invitations/invitation-token.js';

const NOW = new Date('2026-12-10T12:00:00Z');

interface TokenRow {
  id: string;
  tenantId: string;
  alarmId: string;
  recipientKind: 'USER' | 'EMPLOYEE';
  recipientId: string;
  notificationId: string | null;
  tokenHash: string;
  expiresAt: Date;
  usedAt: Date | null;
}

/** One in-memory database shared by the mail loader and the link service. */
function world() {
  const tokens: TokenRow[] = [];
  let acked = false;
  const alarm = () => ({
    id: 'alarm-1',
    tenantId: 't1',
    siteId: 'site-1',
    deviceId: 'dev-1',
    code: 'DOOR_OPEN',
    channel: 0,
    state: 'OPEN',
    openedAt: new Date('2026-12-10T11:00:00Z'),
    closedAt: null,
    peakValue: 5,
    threshold: 3,
    ackedAt: acked ? NOW : null,
    ackedByUserId: null,
    ackedByEmployeeId: acked ? 'emp-1' : null,
    ackedByName: acked ? 'Ana Souza' : null,
    ackChannel: acked ? 'EMAIL_LINK' : null,
    ackNote: null,
    device: { name: 'Câmara' },
    site: { name: 'Centro', timezone: 'America/Sao_Paulo' },
  });
  const matches = (t: TokenRow, where: Partial<TokenRow>): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && 'gt' in v) return t.expiresAt > (v as { gt: Date }).gt;
      return (t as unknown as Record<string, unknown>)[k] === v;
    });
  const ackToken = {
    upsert: (args: {
      where: { notificationId: string };
      create: Omit<TokenRow, 'id' | 'usedAt'>;
      update: Partial<TokenRow>;
    }) => {
      const existing = tokens.find((t) => t.notificationId === args.where.notificationId);
      if (existing) Object.assign(existing, args.update);
      else tokens.push({ id: `tok${tokens.length + 1}`, usedAt: null, ...args.create });
      return Promise.resolve({});
    },
    updateMany: (args: { where: Partial<TokenRow>; data: Partial<TokenRow> }) => {
      const hit = tokens.filter((t) => matches(t, args.where));
      for (const t of hit) Object.assign(t, args.data);
      return Promise.resolve({ count: hit.length });
    },
  };
  const tx = {
    ackToken,
    alarm: {
      updateMany: () => {
        if (acked) return Promise.resolve({ count: 0 });
        acked = true;
        return Promise.resolve({ count: 1 });
      },
    },
    auditLog: { create: () => Promise.resolve({}) },
  };
  const prisma = {
    client: {
      ackToken,
      alarm: { findFirst: () => Promise.resolve(alarm()) },
      employee: { findFirst: () => Promise.resolve({ id: 'emp-1', name: 'Ana Souza' }) },
      user: { findFirst: () => Promise.resolve(null) },
      $transaction: (fn: (t: typeof tx) => unknown) => Promise.resolve(fn(tx)),
    },
  };
  const system = {
    client: {
      ackToken: {
        findUnique: (args: { where: { tokenHash: string } }) =>
          Promise.resolve(tokens.find((t) => t.tokenHash === args.where.tokenHash) ?? null),
      },
    },
  };
  const loader = new PrismaMessageLoader(
    prisma as never,
    { webUrl: 'http://web.test', reminderMax: 3 } as never,
    {} as never,
  );
  const links = new AckLinksService(
    system as never,
    prisma as never,
    { publish: vi.fn(() => Promise.resolve()) } as never,
  );
  return { tokens, loader, links, tokenOf: (content: { text: string }) => linkToken(content.text) };
}

function linkToken(text: string): string {
  const m = /\/ack\?token=([A-Za-z0-9_%-]+)/.exec(text);
  if (!m?.[1]) throw new Error('no ack link in the message');
  return decodeURIComponent(m[1]);
}

const notification = (
  id: string,
  kind: 'OPEN' | 'REMINDER',
  sequence: number,
): NotificationRecord => ({
  id,
  tenantId: 't1',
  alarmId: 'alarm-1',
  recipientKind: 'EMPLOYEE',
  recipientId: 'emp-1',
  email: 'ana@x.test',
  kind,
  sequence,
  digestDate: null,
  status: 'QUEUED',
});

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

describe('one acknowledgement token per notification', () => {
  it('the OPEN link still works after a REMINDER send fails', async () => {
    const w = world();
    // OPEN is delivered.
    const open = await w.loader.load(notification('n-open', 'OPEN', 0), NOW);
    if ('skip' in open) throw new Error('unexpected skip');
    const openToken = w.tokenOf(open.content);

    // The REMINDER builds its token, then the SMTP send fails on every attempt.
    const sender = new MailSender(
      {
        find: () => Promise.resolve(notification('n-rem', 'REMINDER', 1)),
        finish: () => Promise.resolve(true),
      },
      w.loader,
      { sendMessage: () => Promise.reject(new Error('smtp down')) },
      new MemoryMailBudget(10),
      { log: () => undefined, warn: () => undefined },
    );
    await expect(sender.process('t1', 'n-rem', true, NOW)).rejects.toThrow('smtp down');

    expect(w.tokens).toHaveLength(2); // the undelivered reminder token is kept, harmless
    expect(w.tokens.map((t) => t.notificationId).sort()).toEqual(['n-open', 'n-rem']);
    const view = await w.links.lookup(openToken, NOW);
    expect(view.recipientName).toBe('Ana Souza');
    expect(await status(w.links.acknowledge(openToken, NOW))).toBe(200);
  });

  it('a retry of the same notification replaces its own token, not a delivered one', async () => {
    const w = await Promise.resolve(world());
    const first = await w.loader.load(notification('n-open', 'OPEN', 0), NOW);
    const second = await w.loader.load(notification('n-open', 'OPEN', 0), NOW);
    if ('skip' in first || 'skip' in second) throw new Error('unexpected skip');
    expect(w.tokens).toHaveLength(1);
    expect(w.tokens[0]?.tokenHash).toBe(hashToken(w.tokenOf(second.content)));
  });

  it('acknowledging with the reminder link invalidates the OPEN link too', async () => {
    const w = world();
    const open = await w.loader.load(notification('n-open', 'OPEN', 0), NOW);
    const reminder = await w.loader.load(notification('n-rem', 'REMINDER', 1), NOW);
    if ('skip' in open || 'skip' in reminder) throw new Error('unexpected skip');
    const openToken = w.tokenOf(open.content);
    const reminderToken = w.tokenOf(reminder.content);
    expect(openToken).not.toBe(reminderToken);

    expect(await status(w.links.acknowledge(reminderToken, NOW))).toBe(200);
    expect(w.tokens.every((t) => t.usedAt !== null)).toBe(true);
    expect(await status(w.links.lookup(openToken, NOW))).toBe(404);
    expect(await status(w.links.acknowledge(openToken, NOW))).toBe(404);
  });
});

describe('recipient still on the site at send time', () => {
  function loaderWith(over: {
    employee?: (where: unknown) => unknown;
    user?: (where: unknown) => unknown;
  }) {
    const prisma = {
      client: {
        alarm: {
          findFirst: () =>
            Promise.resolve({
              id: 'alarm-1',
              tenantId: 't1',
              siteId: 'site-1',
              deviceId: 'd',
              code: 'DOOR_OPEN',
              channel: 0,
              state: 'OPEN',
              openedAt: NOW,
              closedAt: null,
              peakValue: null,
              threshold: null,
              ackedAt: null,
              ackedByName: null,
              device: { name: 'Câmara' },
              site: { name: 'Centro', timezone: 'America/Sao_Paulo' },
            }),
        },
        employee: {
          findFirst: (a: { where: unknown }) => Promise.resolve(over.employee?.(a.where) ?? null),
        },
        user: {
          findFirst: (a: { where: unknown }) => Promise.resolve(over.user?.(a.where) ?? null),
        },
        ackToken: { upsert: vi.fn(() => Promise.resolve({})) },
      },
    };
    return {
      prisma,
      loader: new PrismaMessageLoader(
        prisma as never,
        { webUrl: 'http://web.test', reminderMax: 3 } as never,
        {} as never,
      ),
    };
  }

  it('an employee no longer linked to the site is SKIPPED (not-recipient), no token created', async () => {
    const seen: unknown[] = [];
    const t = loaderWith({ employee: (w) => (seen.push(w), null) });
    expect(await t.loader.load(notification('n1', 'OPEN', 0), NOW)).toEqual({
      skip: 'not-recipient',
    });
    expect(seen[0]).toMatchObject({
      id: 'emp-1',
      tenantId: 't1',
      sites: { some: { siteId: 'site-1' } },
    });
    expect(t.prisma.client.ackToken.upsert).not.toHaveBeenCalled();
  });

  it('a user is checked as active OWNER or ADMIN assigned to the alarm site', async () => {
    const seen: unknown[] = [];
    const t = loaderWith({ user: (w) => (seen.push(w), null) });
    const n = {
      ...notification('n1', 'OPEN', 0),
      recipientKind: 'USER' as const,
      recipientId: 'u1',
    };
    expect(await t.loader.load(n, NOW)).toEqual({ skip: 'not-recipient' });
    expect(seen[0]).toMatchObject({
      id: 'u1',
      tenantId: 't1',
      active: true,
      OR: [{ role: 'OWNER' }, { role: 'ADMIN', assignments: { some: { siteId: 'site-1' } } }],
    });
  });

  it('CLOSE mails are checked too', async () => {
    const t = loaderWith({});
    expect(await t.loader.load({ ...notification('n1', 'OPEN', 0), kind: 'CLOSE' }, NOW)).toEqual({
      skip: 'not-recipient',
    });
  });
});
