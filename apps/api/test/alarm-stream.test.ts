import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serveAlarmStream, sseFrame } from '../src/alarms/alarm-stream.js';
import type { AlarmSignal } from '../src/alerts/alarm-bus.js';
import type { Actor } from '../src/auth/actor.js';

const actor: Actor = {
  userId: 'u1',
  role: 'ADMIN',
  tenantId: 'fresh',
  siteIds: ['centro'],
  name: 'A',
  email: 'a@x.test',
  tenant: { id: 'fresh', name: 'Fresh', slug: 'fresh', status: 'ACTIVE' },
};

const alarm = (id: string) => ({
  id,
  siteId: 'centro',
  deviceId: 'd',
  deviceName: 'Câmara',
  code: 'DOOR_OPEN' as const,
  channel: 0,
  state: 'OPEN' as const,
  openedAt: '2026-12-10T12:00:00.000Z',
  closedAt: null,
  peakValue: null,
  threshold: null,
  ack: null,
});

function harness(
  load: (a: Actor, id: string) => Promise<ReturnType<typeof alarm> | null>,
  authorize: () => Promise<Actor | null> = () => Promise.resolve(actor),
  extra: { maxLifetimeMs?: number } = {},
) {
  const headers: Record<string, string> = {};
  const written: string[] = [];
  let emit: (s: AlarmSignal) => void = () => undefined;
  let closeReq: () => void = () => undefined;
  const state = { unsubscribed: false, subscribedTenant: '' };
  const res = {
    writableEnded: false,
    setHeader: (k: string, v: string) => void (headers[k] = v),
    flushHeaders: vi.fn(),
    write: (c: string) => (written.push(c), true),
    end: vi.fn(),
  };
  const req = { on: (_e: string, cb: () => void) => void (closeReq = cb) };
  const bus = {
    subscribe: (tenant: string, l: (s: AlarmSignal) => void) => {
      state.subscribedTenant = tenant;
      emit = l;
      return () => void (state.unsubscribed = true);
    },
  };
  serveAlarmStream(actor, req as never, res as never, {
    bus,
    load,
    authorize,
    heartbeatMs: 15_000,
    ...extra,
  });
  return {
    headers,
    written,
    state,
    res,
    emit: (s: AlarmSignal) => emit(s),
    close: () => closeReq(),
  };
}

describe('serveAlarmStream', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sets the streaming headers (no buffering, no transform, no cache) and flushes them', () => {
    const h = harness(() => Promise.resolve(null));
    expect(h.headers).toMatchObject({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    expect(h.res.flushHeaders).toHaveBeenCalled();
    expect(h.written[0]).toContain(': connected');
    expect(h.state.subscribedTenant).toBe('fresh');
  });

  it('sends only alarms the scoped load returns; others are dropped silently', async () => {
    const h = harness((_a, id) => Promise.resolve(id === 'mine' ? alarm('mine') : null));
    h.emit({ type: 'opened', alarmId: 'other-site' });
    h.emit({ type: 'opened', alarmId: 'mine' });
    await vi.advanceTimersByTimeAsync(0);
    const frames = h.written.filter((w) => w.startsWith('event: alarm'));
    expect(frames).toEqual([sseFrame({ type: 'opened', alarm: alarm('mine') })]);
    expect(frames[0]).toMatch(/^event: alarm\ndata: \{.*\}\n\n$/);
    expect(h.written.join('')).not.toContain('other-site');
  });

  it('keeps events in order even when a load is slow', async () => {
    const h = harness(async (_a, id) => {
      if (id === 'slow') await new Promise((r) => setTimeout(r, 50));
      return alarm(id);
    });
    h.emit({ type: 'opened', alarmId: 'slow' });
    h.emit({ type: 'closed', alarmId: 'fast' });
    await vi.advanceTimersByTimeAsync(100);
    const ids = h.written
      .filter((w) => w.startsWith('event: alarm'))
      .map((w) => (JSON.parse(w.split('data: ')[1] ?? '{}') as { alarm: { id: string } }).alarm.id);
    expect(ids).toEqual(['slow', 'fast']);
  });

  it('a failing load does not end the stream', async () => {
    let n = 0;
    const h = harness(() =>
      n++ === 0 ? Promise.reject(new Error('db')) : Promise.resolve(alarm('ok')),
    );
    h.emit({ type: 'opened', alarmId: 'x' });
    h.emit({ type: 'opened', alarmId: 'y' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.written.filter((w) => w.startsWith('event: alarm'))).toHaveLength(1);
  });

  it('writes a heartbeat comment every 15 seconds and cleans up on disconnect', async () => {
    const h = harness(() => Promise.resolve(alarm('a')));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.written.filter((w) => w === ': keepalive\n\n')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.written.filter((w) => w === ': keepalive\n\n')).toHaveLength(3);
    h.close();
    expect(h.state.unsubscribed).toBe(true);
    const before = h.written.length;
    await vi.advanceTimersByTimeAsync(60_000);
    h.emit({ type: 'opened', alarmId: 'late' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.written.length).toBe(before);
  });

  const events = (h: ReturnType<typeof harness>) =>
    h.written.filter((w) => w.startsWith('event: alarm'));
  const ended = (h: ReturnType<typeof harness>) => h.written.includes('event: end\ndata: {}\n\n');

  it('a signed-out session ends the stream with `event: end` and delivers nothing more', async () => {
    let signedIn = true;
    const h = harness(
      (_a, id) => Promise.resolve(alarm(id)),
      () => Promise.resolve(signedIn ? actor : null),
    );
    h.emit({ type: 'opened', alarmId: 'one' });
    await vi.advanceTimersByTimeAsync(0);
    expect(events(h)).toHaveLength(1);

    signedIn = false;
    await vi.advanceTimersByTimeAsync(31_000); // past the 30 s cache
    h.emit({ type: 'opened', alarmId: 'two' });
    await vi.advanceTimersByTimeAsync(0);
    expect(events(h)).toHaveLength(1);
    expect(ended(h)).toBe(true);
    expect(h.res.end).toHaveBeenCalled();
    expect(h.state.unsubscribed).toBe(true);
  });

  it('an idle signed-out stream is also ended by the heartbeat re-check', async () => {
    const h = harness(
      () => Promise.resolve(null),
      () => Promise.resolve(null),
    );
    await vi.advanceTimersByTimeAsync(45_000);
    expect(ended(h)).toBe(true);
  });

  it('an inactive tenant or a failing re-check ends the stream (fail closed)', async () => {
    const suspended = harness(
      (_a, id) => Promise.resolve(alarm(id)),
      () => Promise.resolve({ ...actor, tenant: { ...actor.tenant!, status: 'SUSPENDED' } }),
    );
    await vi.advanceTimersByTimeAsync(31_000);
    suspended.emit({ type: 'opened', alarmId: 'x' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ended(suspended)).toBe(true);
    expect(events(suspended)).toHaveLength(0);

    const broken = harness(
      (_a, id) => Promise.resolve(alarm(id)),
      () => Promise.reject(new Error('db')),
    );
    await vi.advanceTimersByTimeAsync(31_000);
    broken.emit({ type: 'opened', alarmId: 'x' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ended(broken)).toBe(true);
  });

  it('the fresh site assignments decide: an unassigned site stops delivery', async () => {
    let siteIds: string[] = ['centro'];
    const seen: string[][] = [];
    const h = harness(
      (a, id) => {
        seen.push([...a.siteIds]);
        return Promise.resolve(a.siteIds.includes('centro') ? alarm(id) : null);
      },
      () => Promise.resolve({ ...actor, siteIds }),
    );
    h.emit({ type: 'opened', alarmId: 'before' });
    await vi.advanceTimersByTimeAsync(0);
    expect(events(h)).toHaveLength(1);

    siteIds = []; // unassigned from Centro
    await vi.advanceTimersByTimeAsync(31_000);
    h.emit({ type: 'opened', alarmId: 'after' });
    await vi.advanceTimersByTimeAsync(0);
    expect(events(h)).toHaveLength(1);
    expect(seen.at(-1)).toEqual([]);
    expect(ended(h)).toBe(false); // still signed in, just nothing in scope
  });

  it('the re-check is cached for 30 seconds', async () => {
    const authorize = vi.fn(() => Promise.resolve(actor));
    const h = harness((_a, id) => Promise.resolve(alarm(id)), authorize);
    for (const id of ['a', 'b', 'c']) h.emit({ type: 'opened', alarmId: id });
    await vi.advanceTimersByTimeAsync(0);
    expect(authorize).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(31_000);
    h.emit({ type: 'opened', alarmId: 'd' });
    h.emit({ type: 'opened', alarmId: 'e' });
    await vi.advanceTimersByTimeAsync(0);
    expect(authorize.mock.calls.length).toBeLessThanOrEqual(3); // heartbeat + one event at most
    expect(events(h)).toHaveLength(5);
  });

  it('the lifetime cap (10 minutes) ends the stream with `event: end`', async () => {
    const h = harness((_a, id) => Promise.resolve(alarm(id)));
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(ended(h)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended(h)).toBe(true);
    expect(h.res.end).toHaveBeenCalledTimes(1);
    expect(h.state.unsubscribed).toBe(true);
    const before = h.written.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.written.length).toBe(before);
  });
});
