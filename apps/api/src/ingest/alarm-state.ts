/**
 * Pure decisions about alarm state, kept apart from the database so the ordering rules are
 * unit-tested. The device orders its events by `event_id` within a `boot_id`; the server never
 * trusts arrival order (MQTT QoS 1 redelivers and retries reorder).
 */

export interface OpenAlarm {
  id: string;
  openBootId: bigint;
  openEventId: bigint;
  peakValue: number | null;
}

export interface EventKey {
  bootId: bigint;
  eventId: bigint;
}

export type RaiseDecision =
  /** Nothing is open: open an alarm. */
  | { action: 'open' }
  /** One is already open: the event is stored, the alarm is untouched. */
  | { action: 'none' }
  /** A later event of the same key exists: store the event, open nothing. */
  | { action: 'stale' }
  /** The matching clear arrived first: record the alarm as already closed. */
  | { action: 'open-closed'; closeEventId: bigint };

/**
 * `laterEvent` is the stored event of the same (device, boot, code, channel) with the smallest
 * event id above the raise, if any. A CLEAR there means this raise is already over (recorded as
 * closed). Any other later event, a RAISE included, means this raise is stale: the device moved on
 * (raise 3, clear 4, raise 5 is a different episode), so a late delivery must not open an alarm.
 */
export function decideRaise(
  open: OpenAlarm | null,
  laterEvent: { kind: 'RAISE' | 'CLEAR' | 'UNKNOWN'; eventId: bigint } | null,
): RaiseDecision {
  if (open) return { action: 'none' };
  if (laterEvent?.kind === 'CLEAR') {
    return { action: 'open-closed', closeEventId: laterEvent.eventId };
  }
  if (laterEvent) return { action: 'stale' };
  return { action: 'open' };
}

export type ClearDecision = { action: 'ignore' } | { action: 'close'; peakValue: number | null };

/** The value with the larger magnitude (the alarm's peak keeps the sign of the reading). */
export function larger(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.abs(b) > Math.abs(a) ? b : a;
}

/**
 * A CLEAR closes the open alarm unless it is older than the raise that opened it (same boot,
 * lower event id): that clear belongs to an earlier episode and a late delivery must not close
 * the current one. A clear from another boot closes it: the device restarted and re-evaluated.
 */
export function decideClear(
  open: OpenAlarm | null,
  clear: EventKey & { value: number | null },
): ClearDecision {
  if (!open) return { action: 'ignore' };
  if (open.openBootId === clear.bootId && clear.eventId < open.openEventId) {
    return { action: 'ignore' };
  }
  return { action: 'close', peakValue: larger(open.peakValue, clear.value) };
}
