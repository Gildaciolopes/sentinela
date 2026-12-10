import { DeviceSummarySchema, SiteDetailSchema, type AlarmCode } from '@sentinela/schemas';

/** `GET /api/sites/:id` plus the devices the API adds in F3b; a missing list parses to []. */
export const SiteWithDevicesSchema = SiteDetailSchema.extend({
  devices: DeviceSummarySchema.array().default([]),
});

/** Relative time ("5 minutes ago") in the given locale; under 45 s reads as "now". */
export function relativeAgo(iso: string, nowMs: number, locale: string): string {
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const seconds = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (seconds < 45) return rtf.format(0, 'second');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return rtf.format(-minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (hours < 24) return rtf.format(-hours, 'hour');
  return rtf.format(-Math.round(hours / 24), 'day');
}

export function formatTemp(value: number, locale: string): string {
  const n = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, minimumFractionDigits: 1 });
  return `${n.format(value)} °C`;
}

export function isTemperatureCode(code: AlarmCode): boolean {
  return code === 'TEMP_HIGH' || code === 'TEMP_LOW';
}

/** ANOMALY alarms name the sensor (0 sound, 1 vibration) instead of a probe. */
export function anomalyChannelKey(channel: number): '0' | '1' {
  return channel === 1 ? '1' : '0';
}

/** Value with its unit: °C for temperature codes, minutes for DOOR_OPEN, the score for ANOMALY. */
export function formatAlarmValue(
  code: AlarmCode,
  value: number | null,
  locale: string,
): string | null {
  if (value === null) return null;
  if (isTemperatureCode(code)) return formatTemp(value, locale);
  if (code === 'ANOMALY') {
    return new Intl.NumberFormat(locale, {
      maximumFractionDigits: 2,
      minimumFractionDigits: 2,
    }).format(value);
  }
  if (code === 'DOOR_OPEN') {
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value)} min`;
  }
  return null;
}

export function formatDateTime(iso: string, timeZone: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone,
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString();
  }
}

export type ClaimErrorKey = 'claimInvalid' | 'claimDuplicate' | 'claimForbidden' | 'claimGeneric';

/** 404 is one message for unknown device, wrong code and claimed elsewhere: never say which. */
export function claimErrorKey(status: number): ClaimErrorKey {
  if (status === 404) return 'claimInvalid';
  if (status === 409) return 'claimDuplicate';
  if (status === 403) return 'claimForbidden';
  return 'claimGeneric';
}
