import type {
  AlarmCode,
  AlarmStreamEvent,
  Overview,
  OverviewDevice,
  RiskRank,
} from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';

import {
  applyAlarmEvent,
  orderOverview,
  rankForCode,
  riskPresentation,
  totalDevices,
  totalOpenAlarms,
} from '@/lib/overview';

const NOW = '2026-12-10T12:00:00.000Z';

function device(id: string, risk: RiskRank, extra: Partial<OverviewDevice> = {}): OverviewDevice {
  return {
    id,
    deviceId: `sn-${id}`,
    name: `Device ${id}`,
    siteId: 's1',
    online: true,
    lastSeenAt: NOW,
    fwVersion: null,
    lastReading: null,
    openAlarms: risk <= 2 ? 1 : 0,
    risk,
    worstAlarm: null,
    highLimitC: null,
    spark: [],
    ...extra,
  };
}

function site(id: string, devices: OverviewDevice[], risk?: RiskRank) {
  return {
    id,
    name: `Site ${id}`,
    timezone: 'UTC',
    risk: risk ?? (Math.min(5, ...devices.map((d) => d.risk)) as RiskRank),
    openAlarms: devices.reduce((n, d) => n + d.openAlarms, 0),
    devices,
  };
}

const overview = (...sites: ReturnType<typeof site>[]): Overview => ({ sites, generatedAt: NOW });

describe('orderOverview', () => {
  it('puts the most urgent site and device first, keeping the API order on ties', () => {
    const o = orderOverview(
      overview(
        site('calm', [device('a', 5), device('b', 5)]),
        site('hot', [device('c', 4), device('d', 0), device('e', 3), device('f', 0)]),
        site('door', [device('g', 1)]),
      ),
    );
    expect(o.sites.map((s) => s.id)).toEqual(['hot', 'door', 'calm']);
    expect(o.sites[0]!.devices.map((d) => d.id)).toEqual(['d', 'f', 'e', 'c']);
    expect(o.sites[2]!.devices.map((d) => d.id)).toEqual(['a', 'b']);
  });

  it('does not mutate its input', () => {
    const input = overview(site('x', [device('a', 5), device('b', 0)]));
    orderOverview(input);
    expect(input.sites[0]!.devices.map((d) => d.id)).toEqual(['a', 'b']);
  });
});

describe('risk presentation', () => {
  it('ranks alarm codes by severity', () => {
    expect(rankForCode('TEMP_HIGH')).toBe(0);
    expect(rankForCode('TEMP_LOW')).toBe(0);
    expect(rankForCode('POWER_LOSS')).toBe(0);
    expect(rankForCode('DOOR_OPEN')).toBe(1);
    expect(rankForCode('PROBE_FAULT')).toBe(2);
    expect(rankForCode('DEVICE_SILENT')).toBe(2);
    expect(rankForCode('ANOMALY')).toBe(2);
  });

  it('maps ranks to a labelled chip and a semantic tone', () => {
    expect(riskPresentation(0)).toEqual({ kind: 'alarm', tone: 'alarm' });
    expect(riskPresentation(1)).toEqual({ kind: 'alarm', tone: 'alarm' });
    expect(riskPresentation(2)).toEqual({ kind: 'alarmMinor', tone: 'warning' });
    expect(riskPresentation(3)).toEqual({ kind: 'offline', tone: 'muted' });
    expect(riskPresentation(4)).toEqual({ kind: 'near', tone: 'warning' });
    expect(riskPresentation(5)).toEqual({ kind: 'ok', tone: 'ok' });
  });
});

function alarmEvent(
  type: AlarmStreamEvent['type'],
  deviceId: string,
  code: AlarmCode,
  state: 'OPEN' | 'CLOSED' = 'OPEN',
): AlarmStreamEvent {
  return {
    type,
    alarm: {
      id: `al-${deviceId}-${code}`,
      siteId: 's1',
      deviceId,
      deviceName: 'x',
      code,
      channel: 0,
      state,
      openedAt: NOW,
      closedAt: state === 'CLOSED' ? NOW : null,
      peakValue: null,
      threshold: null,
      ack: null,
    },
  };
}

describe('applyAlarmEvent', () => {
  const base = () => overview(site('s1', [device('a', 5), device('b', 5)]));

  it('moves a device with a new alarm to the top and raises the site risk', () => {
    const o = applyAlarmEvent(base(), alarmEvent('opened', 'b', 'TEMP_HIGH'));
    expect(o.sites[0]!.devices.map((d) => d.id)).toEqual(['b', 'a']);
    expect(o.sites[0]!.devices[0]).toMatchObject({
      risk: 0,
      openAlarms: 1,
      worstAlarm: 'TEMP_HIGH',
    });
    expect(o.sites[0]).toMatchObject({ risk: 0, openAlarms: 1 });
    expect(totalOpenAlarms(o)).toBe(1);
  });

  it('keeps the worse rank when a milder alarm opens', () => {
    const first = applyAlarmEvent(base(), alarmEvent('opened', 'a', 'TEMP_HIGH'));
    const second = applyAlarmEvent(first, alarmEvent('opened', 'a', 'DOOR_OPEN'));
    expect(second.sites[0]!.devices[0]).toMatchObject({
      risk: 0,
      openAlarms: 2,
      worstAlarm: 'TEMP_HIGH',
    });
  });

  it('when the last alarm closes the counts drop but the rank is left to the refetch', () => {
    const opened = applyAlarmEvent(base(), alarmEvent('opened', 'a', 'DOOR_OPEN'));
    const closed = applyAlarmEvent(opened, alarmEvent('closed', 'a', 'DOOR_OPEN', 'CLOSED'));
    expect(closed.sites[0]!.devices.find((d) => d.id === 'a')).toMatchObject({
      risk: 1,
      openAlarms: 0,
      worstAlarm: null,
    });
    expect(closed.sites[0]!.openAlarms).toBe(0);
  });

  it('a duplicate event (same alarm id and type) is applied once', () => {
    const seen = new Set<string>();
    const event = alarmEvent('opened', 'a', 'TEMP_HIGH');
    const once = applyAlarmEvent(base(), event, seen);
    const twice = applyAlarmEvent(once, event, seen);
    expect(twice).toBe(once);
    expect(twice.sites[0]!.devices[0]).toMatchObject({ openAlarms: 1 });
    expect(twice.sites[0]!.openAlarms).toBe(1);
    // A different type of the same alarm is a different event.
    const closed = applyAlarmEvent(twice, alarmEvent('closed', 'a', 'TEMP_HIGH', 'CLOSED'), seen);
    expect(closed.sites[0]!.openAlarms).toBe(0);
    expect(applyAlarmEvent(closed, alarmEvent('closed', 'a', 'TEMP_HIGH', 'CLOSED'), seen)).toBe(
      closed,
    );
  });

  it('ignores acknowledgements and devices it does not know', () => {
    const o = base();
    expect(applyAlarmEvent(o, alarmEvent('acknowledged', 'a', 'TEMP_HIGH'))).toBe(o);
    expect(applyAlarmEvent(o, alarmEvent('opened', 'zzz', 'TEMP_HIGH'))).toBe(o);
  });

  it('counts devices', () => {
    expect(totalDevices(base())).toBe(2);
    expect(totalDevices(overview())).toBe(0);
  });
});
