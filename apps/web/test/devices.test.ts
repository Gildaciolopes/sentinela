import { describe, expect, it } from 'vitest';

import {
  SiteWithDevicesSchema,
  claimErrorKey,
  formatAlarmValue,
  formatTemp,
  relativeAgo,
} from '../src/lib/devices';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe('relativeAgo', () => {
  it('reads recent times as now', () => {
    expect(relativeAgo(ago(10_000), NOW, 'en')).toBe('now');
    expect(relativeAgo(ago(10_000), NOW, 'pt-BR')).toBe('agora');
  });
  it('uses minutes, hours and days in the active locale', () => {
    expect(relativeAgo(ago(5 * 60_000), NOW, 'en')).toBe('5 minutes ago');
    expect(relativeAgo(ago(5 * 60_000), NOW, 'pt-BR')).toBe('há 5 minutos');
    expect(relativeAgo(ago(3 * 3_600_000), NOW, 'en')).toBe('3 hours ago');
    expect(relativeAgo(ago(2 * 86_400_000), NOW, 'en')).toBe('2 days ago');
  });
  it('never reads the future (clock skew)', () => {
    expect(relativeAgo(new Date(NOW + 60_000).toISOString(), NOW, 'en')).toBe('now');
  });
});

describe('value formatting', () => {
  it('formats temperatures with one decimal and °C per locale', () => {
    expect(formatTemp(-18.24, 'en')).toBe('-18.2 °C');
    expect(formatTemp(-18.24, 'pt-BR')).toBe('-18,2 °C');
  });
  it('picks the unit by alarm code', () => {
    expect(formatAlarmValue('TEMP_HIGH', 9.5, 'en')).toBe('9.5 °C');
    expect(formatAlarmValue('TEMP_LOW', -30, 'en')).toBe('-30.0 °C');
    expect(formatAlarmValue('DOOR_OPEN', 6, 'en')).toBe('6 min');
    expect(formatAlarmValue('POWER_LOSS', null, 'en')).toBeNull();
    expect(formatAlarmValue('DEVICE_SILENT', 3, 'en')).toBeNull();
    expect(formatAlarmValue('TEMP_HIGH', null, 'en')).toBeNull();
    expect(formatAlarmValue('ANOMALY', 7.42, 'en')).toBe('7.42');
    expect(formatAlarmValue('ANOMALY', 4, 'pt-BR')).toBe('4,00');
  });
});

describe('claimErrorKey', () => {
  it('maps statuses without revealing which check failed', () => {
    expect(claimErrorKey(404)).toBe('claimInvalid');
    expect(claimErrorKey(409)).toBe('claimDuplicate');
    expect(claimErrorKey(403)).toBe('claimForbidden');
    expect(claimErrorKey(0)).toBe('claimGeneric');
    expect(claimErrorKey(500)).toBe('claimGeneric');
  });
});

describe('SiteWithDevicesSchema', () => {
  const site = {
    id: 's1',
    name: 'Loja',
    timezone: 'America/Sao_Paulo',
    createdAt: '2026-12-10T12:00:00.000Z',
    employees: [],
    admins: [],
  };
  it('parses a SiteDetail without devices to []', () => {
    const parsed = SiteWithDevicesSchema.parse(site);
    expect(parsed.devices).toEqual([]);
  });
  it('parses devices when present', () => {
    const device = {
      id: 'd1',
      deviceId: 'sim-door-01',
      name: 'Câmara',
      siteId: 's1',
      online: true,
      lastSeenAt: '2026-12-10T11:59:00.000Z',
      fwVersion: null,
      lastReading: null,
      openAlarms: 0,
    };
    expect(SiteWithDevicesSchema.parse({ ...site, devices: [device] }).devices).toHaveLength(1);
  });
});
