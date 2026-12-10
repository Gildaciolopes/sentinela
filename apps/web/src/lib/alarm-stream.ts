import {
  AlarmStreamEventSchema,
  type AlarmStreamEvent,
  type AlarmWithAck,
} from '@sentinela/schemas';

/** Pure helpers for the live alarm stream: parsing, list merge, per-site counts, toast queue. */

/** Parses the `data:` of one `event: alarm` message; null when it is not a valid event. */
export function parseStreamEvent(data: string): AlarmStreamEvent | null {
  try {
    const parsed = AlarmStreamEventSchema.safeParse(JSON.parse(data));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Merges one event into the list of OPEN alarms of one site (`siteId`), newest first.
 * opened: insert at the top; closed: drop from the open list; acknowledged: replace (or insert
 * when it is open and unknown). Events of other sites leave the list untouched (same reference); without `siteId` every site counts.
 */
export function mergeAlarmEvent(
  list: AlarmWithAck[],
  event: AlarmStreamEvent,
  siteId?: string,
): AlarmWithAck[] {
  const { alarm } = event;
  if (siteId !== undefined && alarm.siteId !== siteId) return list;
  const without = list.filter((a) => a.id !== alarm.id);
  if (event.type === 'closed' || alarm.state === 'CLOSED') return without;
  const known = without.length !== list.length;
  if (event.type === 'acknowledged' && known) {
    return list.map((a) => (a.id === alarm.id ? alarm : a));
  }
  return [alarm, ...without];
}

/** Open-alarm count deltas per site, driven by events and de-duplicated by alarm id. */
export type CountState = {
  seen: Record<string, 'open' | 'closed'>;
  delta: Record<string, number>;
};
export const emptyCounts: CountState = { seen: {}, delta: {} };

export function applyCountEvent(state: CountState, event: AlarmStreamEvent): CountState {
  const { alarm } = event;
  const prev = state.seen[alarm.id];
  let step = 0;
  if (event.type === 'opened' && alarm.state === 'OPEN' && prev !== 'open') step = 1;
  else if ((event.type === 'closed' || alarm.state === 'CLOSED') && prev !== 'closed') {
    // An unseen alarm that closes was open at page load, so the server already counted it.
    step = -1;
  }
  if (step === 0) return state;
  return {
    seen: { ...state.seen, [alarm.id]: step === 1 ? 'open' : 'closed' },
    delta: { ...state.delta, [alarm.siteId]: (state.delta[alarm.siteId] ?? 0) + step },
  };
}

/**
 * Restarts the per-site deltas (the server-rendered numbers of a freshly loaded page already
 * include earlier events). `seen` stays, so a repeated event is still not counted twice.
 */
export function resetDeltas(state: CountState): CountState {
  return Object.keys(state.delta).length === 0 ? state : { seen: state.seen, delta: {} };
}

export type Toast = { id: string; alarm: AlarmWithAck };
export const MAX_TOASTS = 3;
export const TOAST_MS = 8000;

/** Newest toast first; capped; the same alarm id replaces its older toast. */
export function pushToast(queue: Toast[], toast: Toast, max = MAX_TOASTS): Toast[] {
  return [toast, ...queue.filter((t) => t.id !== toast.id)].slice(0, max);
}

export function dismissToast(queue: Toast[], id: string): Toast[] {
  return queue.filter((t) => t.id !== id);
}

/** Only newly opened alarms announce themselves. */
export function toastFor(event: AlarmStreamEvent): Toast | null {
  return event.type === 'opened' && event.alarm.state === 'OPEN'
    ? { id: event.alarm.id, alarm: event.alarm }
    : null;
}

/** Reconnect delays after an error, in ms; the last one repeats. */
export const BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];

export function backoffDelay(attempt: number): number {
  return BACKOFF_MS[Math.min(Math.max(attempt, 0), BACKOFF_MS.length - 1)] ?? 30_000;
}

/**
 * Every open after the first is a reconnect: events may have been missed while the stream was
 * down, so the page re-reads the server state (`opens` is how many times it opened before).
 */
export function shouldResync(opensBefore: number): boolean {
  return opensBefore > 0;
}

export type ErrorDecision = 'signed-out' | 'stop' | 'retry';

/**
 * What to do after the stream failed for good (the browser gave up), given the status of a
 * `/api/me` probe (`null` when the probe itself failed): 401 means the session is gone, so retrying
 * is pointless and the page shows the signed-out state; 403 means the account may not read
 * alarms, so it stops quietly; anything else is a transient fault and the backoff continues.
 */
export function decideAfterError(meStatus: number | null): ErrorDecision {
  if (meStatus === 401) return 'signed-out';
  if (meStatus === 403) return 'stop';
  return 'retry';
}
