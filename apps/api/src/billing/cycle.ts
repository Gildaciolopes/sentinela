/** Calendar helpers of the billing cycle. All dates are UTC days (`YYYY-MM-DD`, Prisma `@db.Date`). */

export const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

/** Midnight UTC of a `YYYY-MM-DD` string. */
export const dayStart = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);

export const todayUtc = (now: Date): Date => dayStart(isoDay(now));

export const addDays = (d: Date, days: number): Date =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days));

/**
 * `anchor` plus `months`, keeping the anchor's day of month; a short month clamps to its last day
 * (31 Jan + 1 month = 28 Feb), and the next one goes back to the anchor day (31 Mar).
 */
export function addMonthsKeepingDay(anchor: Date, months: number): Date {
  const total = anchor.getUTCFullYear() * 12 + anchor.getUTCMonth() + months;
  const year = Math.floor(total / 12);
  const month = total % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(anchor.getUTCDate(), lastDay)));
}

/**
 * The first cycle due date strictly after `today`, never earlier than `current`: the date the
 * subscription's `nextDueDate` moves to once the cycle that ended on `current` is over.
 */
export function nextCycleDueDate(anchor: Date, current: Date, today: Date): Date {
  let n = 0;
  let candidate = anchor;
  // Walk the cycle from the anchor; bounded by the months between anchor and today.
  while (candidate <= today || candidate <= current) {
    n += 1;
    candidate = addMonthsKeepingDay(anchor, n);
    if (n > 12 * 100) throw new RangeError('cycle did not advance');
  }
  return candidate;
}

/**
 * The allocations after the pool shrinks to `target`: only free slots (allocation above what the
 * site already claimed) are removed, largest free slice first, so no claimed device is orphaned.
 * Returns the new allocation per site; the caller guarantees `sum(claimed) <= target`.
 */
export function trimAllocations(
  rows: readonly { siteId: string; devices: number; claimed: number }[],
  target: number,
): Map<string, number> {
  const out = new Map(rows.map((r) => [r.siteId, r.devices]));
  let excess = rows.reduce((n, r) => n + r.devices, 0) - target;
  while (excess > 0) {
    let best: { siteId: string; free: number } | null = null;
    for (const r of rows) {
      const free = (out.get(r.siteId) ?? 0) - r.claimed;
      if (free > 0 && (best === null || free > best.free)) best = { siteId: r.siteId, free };
    }
    if (!best) break; // only claimed devices left: nothing more can be trimmed
    out.set(best.siteId, (out.get(best.siteId) ?? 0) - 1);
    excess -= 1;
  }
  return out;
}
