import { describe, expect, it } from 'vitest';
import { decideClear, decideRaise, larger, type OpenAlarm } from '../src/ingest/alarm-state.js';

const open = (over: Partial<OpenAlarm> = {}): OpenAlarm => ({
  id: 'a1',
  openBootId: 10n,
  openEventId: 5n,
  peakValue: 8,
  ...over,
});

describe('decideRaise', () => {
  it('opens when nothing is open', () => {
    expect(decideRaise(null, null)).toEqual({ action: 'open' });
  });

  it('a raise while one is open changes nothing', () => {
    expect(decideRaise(open(), null)).toEqual({ action: 'none' });
  });

  it('a raise whose clear already arrived is recorded as closed', () => {
    expect(decideRaise(null, { kind: 'CLEAR', eventId: 6n })).toEqual({
      action: 'open-closed',
      closeEventId: 6n,
    });
  });

  it('a stale raise (any later event of the same key exists) opens nothing', () => {
    expect(decideRaise(null, { kind: 'RAISE', eventId: 5n })).toEqual({ action: 'stale' });
    expect(decideRaise(null, { kind: 'UNKNOWN', eventId: 5n })).toEqual({ action: 'stale' });
  });
});

describe('late raise after its episode ended', () => {
  it('RAISE#5, CLEAR#6, then a late RAISE#3: no alarm is opened', () => {
    // After #5 and #6 the alarm is closed (open = null). The store looks for the smallest stored
    // event above #3 of the same key: that is #5, a RAISE.
    expect(decideRaise(null, { kind: 'RAISE', eventId: 5n })).toEqual({ action: 'stale' });
  });
});

describe('decideClear', () => {
  it('ignores a clear when nothing is open', () => {
    expect(decideClear(null, { bootId: 10n, eventId: 9n, value: 1 })).toEqual({ action: 'ignore' });
  });

  it('closes with the larger magnitude as the peak', () => {
    expect(decideClear(open({ peakValue: 8 }), { bootId: 10n, eventId: 6n, value: 12 })).toEqual({
      action: 'close',
      peakValue: 12,
    });
    expect(decideClear(open({ peakValue: 8 }), { bootId: 10n, eventId: 6n, value: 3 })).toEqual({
      action: 'close',
      peakValue: 8,
    });
  });

  it('a clear older than the raise of the same boot is ignored', () => {
    expect(decideClear(open(), { bootId: 10n, eventId: 4n, value: 1 })).toEqual({
      action: 'ignore',
    });
  });

  it('a clear with the same id as the raise is not older, so it closes', () => {
    expect(decideClear(open(), { bootId: 10n, eventId: 5n, value: 1 }).action).toBe('close');
  });

  it('a clear from another boot closes: the device restarted and re-evaluated', () => {
    expect(decideClear(open(), { bootId: 11n, eventId: 1n, value: null }).action).toBe('close');
  });
});

describe('larger', () => {
  it('keeps the sign of the reading with the bigger magnitude', () => {
    expect(larger(-18, -5)).toBe(-18);
    expect(larger(null, 2)).toBe(2);
    expect(larger(2, null)).toBe(2);
    expect(larger(null, null)).toBeNull();
  });
});
