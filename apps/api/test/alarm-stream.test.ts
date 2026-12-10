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

function harness(load: (a: Actor, id: string) => Promise<ReturnType<typeof alarm> | null>) {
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
  serveAlarmStream(actor, req as never, res as never, { bus, load, heartbeatMs: 15_000 });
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
});
