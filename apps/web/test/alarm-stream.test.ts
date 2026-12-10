import type { AlarmStreamEvent, AlarmWithAck } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';

import {
  applyCountEvent,
  backoffDelay,
  decideAfterError,
  dismissToast,
  emptyCounts,
  mergeAlarmEvent,
  parseStreamEvent,
  pushToast,
  resetDeltas,
  shouldResync,
  toastFor,
} from '../src/lib/alarm-stream';

const alarm = (id: string, over: Partial<AlarmWithAck> = {}): AlarmWithAck => ({
  id,
  siteId: 's1',
  deviceId: 'd1',
  deviceName: 'Câmara fria',
  code: 'DOOR_OPEN',
  channel: 0,
  state: 'OPEN',
  openedAt: '2026-01-01T10:00:00.000Z',
  closedAt: null,
  peakValue: 5,
  threshold: 3,
  ack: null,
  ...over,
});
const ev = (type: AlarmStreamEvent['type'], a: AlarmWithAck): AlarmStreamEvent => ({
  type,
  alarm: a,
});
const ack = {
  ackedAt: '2026-01-01T10:05:00.000Z',
  channel: 'DASHBOARD' as const,
  byName: 'Ana',
  byKind: 'user' as const,
  note: null,
};

describe('parseStreamEvent', () => {
  it('accepts a valid event and rejects junk', () => {
    expect(parseStreamEvent(JSON.stringify(ev('opened', alarm('a'))))?.type).toBe('opened');
    expect(parseStreamEvent('not json')).toBeNull();
    expect(parseStreamEvent('{"type":"opened"}')).toBeNull();
  });
});

describe('mergeAlarmEvent', () => {
  it('inserts opened alarms at the top, once', () => {
    const next = mergeAlarmEvent([alarm('a')], ev('opened', alarm('b')), 's1');
    expect(next.map((a) => a.id)).toEqual(['b', 'a']);
    expect(mergeAlarmEvent(next, ev('opened', alarm('b')), 's1').map((a) => a.id)).toEqual([
      'b',
      'a',
    ]);
  });

  it('drops closed alarms from the open list', () => {
    const closed = alarm('a', { state: 'CLOSED', closedAt: '2026-01-01T11:00:00.000Z' });
    const next = mergeAlarmEvent([alarm('a'), alarm('b')], ev('closed', closed), 's1');
    expect(next.map((a) => a.id)).toEqual(['b']);
  });

  it('shows the acknowledgement in place', () => {
    const next = mergeAlarmEvent(
      [alarm('a'), alarm('b')],
      ev('acknowledged', alarm('b', { ack })),
      's1',
    );
    expect(next.map((a) => a.id)).toEqual(['a', 'b']);
    expect(next[1]!.ack?.byName).toBe('Ana');
  });

  it('ignores other sites (same reference)', () => {
    const list = [alarm('a')];
    expect(mergeAlarmEvent(list, ev('opened', alarm('x', { siteId: 's2' })), 's1')).toBe(list);
  });
});

describe('applyCountEvent', () => {
  it('counts opened +1 and closed -1 per site, de-duplicated', () => {
    let s = applyCountEvent(emptyCounts, ev('opened', alarm('a')));
    s = applyCountEvent(s, ev('opened', alarm('a')));
    expect(s.delta.s1).toBe(1);
    s = applyCountEvent(s, ev('closed', alarm('a', { state: 'CLOSED' })));
    s = applyCountEvent(s, ev('closed', alarm('a', { state: 'CLOSED' })));
    expect(s.delta.s1).toBe(0);
    s = applyCountEvent(s, ev('closed', alarm('old', { state: 'CLOSED', siteId: 's2' })));
    expect(s.delta.s2).toBe(-1);
  });

  it('resetDeltas clears the deltas, keeps what was seen and is a no-op when empty', () => {
    const s = applyCountEvent(emptyCounts, ev('opened', alarm('a')));
    expect(s.delta.s1).toBe(1);
    const reset = resetDeltas(s);
    expect(reset.delta).toEqual({});
    expect(reset.seen).toEqual(s.seen);
    // A repeat of an event already counted does not come back after the reset.
    expect(applyCountEvent(reset, ev('opened', alarm('a')))).toBe(reset);
    expect(resetDeltas(emptyCounts)).toBe(emptyCounts);
  });

  it('leaves acknowledgements alone', () => {
    const e = ev('acknowledged', alarm('a', { ack }));
    expect(applyCountEvent(emptyCounts, e)).toBe(emptyCounts);
  });
});

describe('toast queue', () => {
  it('only opened alarms make a toast', () => {
    expect(toastFor(ev('opened', alarm('a')))?.id).toBe('a');
    expect(toastFor(ev('closed', alarm('a', { state: 'CLOSED' })))).toBeNull();
    expect(toastFor(ev('acknowledged', alarm('a', { ack })))).toBeNull();
  });

  it('keeps the newest first, caps the length and dismisses by id', () => {
    let q = pushToast([], { id: 'a', alarm: alarm('a') });
    q = pushToast(q, { id: 'b', alarm: alarm('b') });
    q = pushToast(q, { id: 'a', alarm: alarm('a') });
    expect(q.map((t) => t.id)).toEqual(['a', 'b']);
    q = pushToast(q, { id: 'c', alarm: alarm('c') }, 2);
    expect(q.map((t) => t.id)).toEqual(['c', 'a']);
    expect(dismissToast(q, 'c').map((t) => t.id)).toEqual(['a']);
  });
});

describe('reconnect decisions', () => {
  it('resyncs on every open after the first, never on the first', () => {
    expect([0, 1, 2, 5].map(shouldResync)).toEqual([false, true, true, true]);
  });

  it('after a failure: 401 on /api/me shows signed-out, 403 stops, anything else retries', () => {
    expect(decideAfterError(401)).toBe('signed-out');
    expect(decideAfterError(403)).toBe('stop');
    expect(decideAfterError(200)).toBe('retry');
    expect(decideAfterError(502)).toBe('retry');
    expect(decideAfterError(null)).toBe('retry'); // the probe itself failed: offline
  });

  it('backs off 1, 2, 5, 10, then 30 seconds at most', () => {
    expect([0, 1, 2, 3, 4, 5, 50].map(backoffDelay)).toEqual([
      1000, 2000, 5000, 10_000, 30_000, 30_000, 30_000,
    ]);
    expect(backoffDelay(-1)).toBe(1000);
  });
});
