import type { AlarmStreamEvent, AlarmWithAck } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';

import {
  ALL,
  applyEventToTabs,
  filterAlarms,
  forDevice,
  hitLimit,
  sortAlarms,
  upsertAlarm,
} from '@/lib/alarms-view';

function alarm(id: string, extra: Partial<AlarmWithAck> = {}): AlarmWithAck {
  return {
    id,
    siteId: 's1',
    deviceId: 'd1',
    deviceName: 'Freezer',
    code: 'TEMP_HIGH',
    channel: 0,
    state: 'OPEN',
    openedAt: '2026-12-10T10:00:00.000Z',
    closedAt: null,
    peakValue: null,
    threshold: null,
    ack: null,
    ...extra,
  };
}

describe('alarm list helpers', () => {
  it('sorts open first, then newest first', () => {
    const list = [
      alarm('old-closed', { state: 'CLOSED', openedAt: '2026-12-10T09:00:00.000Z' }),
      alarm('new-closed', { state: 'CLOSED', openedAt: '2026-12-10T11:00:00.000Z' }),
      alarm('open', { openedAt: '2026-12-10T08:00:00.000Z' }),
    ];
    expect(sortAlarms(list).map((a) => a.id)).toEqual(['open', 'new-closed', 'old-closed']);
  });

  it('filters by site and code; "all" keeps everything', () => {
    const list = [
      alarm('a'),
      alarm('b', { code: 'DOOR_OPEN' }),
      alarm('c', { siteId: 's2', code: 'DOOR_OPEN' }),
    ];
    expect(filterAlarms(list, {}).map((a) => a.id)).toEqual(['a', 'b', 'c']);
    expect(filterAlarms(list, { siteId: ALL, code: ALL })).toHaveLength(3);
    expect(filterAlarms(list, { code: 'DOOR_OPEN' }).map((a) => a.id)).toEqual(['b', 'c']);
    expect(filterAlarms(list, { siteId: 's2', code: 'DOOR_OPEN' }).map((a) => a.id)).toEqual(['c']);
    expect(filterAlarms(list, { siteId: 's2', code: 'TEMP_HIGH' })).toEqual([]);
  });

  it('picks the alarms of one device', () => {
    const list = [alarm('a'), alarm('b', { deviceId: 'd2' })];
    expect(forDevice(list, 'd2').map((a) => a.id)).toEqual(['b']);
  });

  it('upserts: replaces in place or prepends', () => {
    const list = [alarm('a'), alarm('b')];
    const acked = alarm('b', {
      ack: { ackedAt: 'x', channel: 'DASHBOARD', byName: 'n', byKind: 'user', note: null },
    });
    expect(upsertAlarm(list, acked)[1]).toBe(acked);
    expect(upsertAlarm(list, alarm('c')).map((a) => a.id)).toEqual(['c', 'a', 'b']);
  });

  it('moves a closed alarm from the active tab to history, and opens go to active', () => {
    const state = { open: [alarm('a')], closed: [alarm('z', { state: 'CLOSED' })] };
    const closed: AlarmStreamEvent = {
      type: 'closed',
      alarm: alarm('a', { state: 'CLOSED', closedAt: '2026-12-10T11:00:00.000Z' }),
    };
    const after = applyEventToTabs(state, closed);
    expect(after.open).toEqual([]);
    expect(after.closed.map((a) => a.id)).toEqual(['a', 'z']);
    const opened: AlarmStreamEvent = { type: 'opened', alarm: alarm('n') };
    expect(applyEventToTabs(after, opened).open.map((a) => a.id)).toEqual(['n']);
  });
});

describe('hitLimit', () => {
  it('is true only when the list is as long as the limit it was fetched with', () => {
    const list = [{ id: 'a' }, { id: 'b' }] as never[];
    expect(hitLimit(list, 2)).toBe(true);
    expect(hitLimit(list, 3)).toBe(false);
    expect(hitLimit([], 200)).toBe(false);
    expect(hitLimit(null, 200)).toBe(false);
  });
});
