import type { AlarmCode, AlarmStreamEvent, AlarmWithAck } from '@sentinela/schemas';

/** Pure list helpers for the alarms page and the device page. */

export type AlarmFilter = { siteId: string; code: string };
export const ALL = 'all';

/** Replaces the alarm with the same id, or puts a new one first. */
export function upsertAlarm(list: AlarmWithAck[], alarm: AlarmWithAck): AlarmWithAck[] {
  const known = list.some((a) => a.id === alarm.id);
  return known ? list.map((a) => (a.id === alarm.id ? alarm : a)) : [alarm, ...list];
}

/** Open alarms first, then newest opened first. */
export function sortAlarms(list: AlarmWithAck[]): AlarmWithAck[] {
  return [...list].sort(
    (a, b) =>
      Number(b.state === 'OPEN') - Number(a.state === 'OPEN') ||
      Date.parse(b.openedAt) - Date.parse(a.openedAt),
  );
}

export function filterAlarms(list: AlarmWithAck[], filter: Partial<AlarmFilter>): AlarmWithAck[] {
  return list.filter(
    (a) =>
      (!filter.siteId || filter.siteId === ALL || a.siteId === filter.siteId) &&
      (!filter.code || filter.code === ALL || a.code === (filter.code as AlarmCode)),
  );
}

/** True when a list fetched with `limit` came back full, so older rows may be missing. */
export function hitLimit(list: AlarmWithAck[] | null, limit: number): boolean {
  return list !== null && list.length >= limit;
}

/** Alarms of one device out of a list. */
export function forDevice(list: AlarmWithAck[], deviceId: string): AlarmWithAck[] {
  return list.filter((a) => a.deviceId === deviceId);
}

/**
 * Splits the live state into the two tabs of the alarms page: open alarms and history. A closed
 * event moves the alarm from the first to the second; other events replace it in place.
 */
export function applyEventToTabs(
  state: { open: AlarmWithAck[]; closed: AlarmWithAck[] },
  event: AlarmStreamEvent,
): { open: AlarmWithAck[]; closed: AlarmWithAck[] } {
  const { alarm } = event;
  const without = (list: AlarmWithAck[]) => list.filter((a) => a.id !== alarm.id);
  if (alarm.state === 'CLOSED') {
    return { open: without(state.open), closed: upsertAlarm(state.closed, alarm) };
  }
  return { open: upsertAlarm(state.open, alarm), closed: without(state.closed) };
}
