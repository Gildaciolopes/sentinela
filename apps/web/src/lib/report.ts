import { MAX_REPORT_DAYS, reportDayCount, ReportDateSchema } from '@sentinela/schemas';

/** Period choices of the temperature report panel (pure, so they can be unit-tested). */

export type ReportPreset = '7d' | '30d' | 'last-month' | 'custom';
export type ReportRangeError = 'required' | 'order' | 'tooLong';

const DAY_MS = 86_400_000;

const pad = (n: number) => String(n).padStart(2, '0');
const fmt = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const parse = (date: string): number => Date.parse(`${date}T00:00:00Z`);

/** Today's calendar date (`YYYY-MM-DD`) in `timeZone`. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return `${get('year')}-${pad(get('month'))}-${pad(get('day'))}`;
}

/** The period of a preset, given today's date at the site. `custom` has none. */
export function presetRange(
  preset: Exclude<ReportPreset, 'custom'>,
  today: string,
): { from: string; to: string } {
  const t = parse(today);
  if (preset === '7d') return { from: fmt(t - 6 * DAY_MS), to: today };
  if (preset === '30d') return { from: fmt(t - 29 * DAY_MS), to: today };
  const d = new Date(t);
  const firstOfThisMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const firstOfLastMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1);
  return { from: fmt(firstOfLastMonth), to: fmt(firstOfThisMonth - DAY_MS) };
}

/** What is wrong with a period, or null when the API will accept it. */
export function rangeError(from: string, to: string): ReportRangeError | null {
  if (!ReportDateSchema.safeParse(from).success || !ReportDateSchema.safeParse(to).success) {
    return 'required';
  }
  const days = reportDayCount(from, to);
  if (days < 1) return 'order';
  return days > MAX_REPORT_DAYS ? 'tooLong' : null;
}

/** The same-origin download URL (the proxy forwards it to the API untouched). */
export function reportUrl(q: { siteId: string; from: string; to: string; locale: string }): string {
  const params = new URLSearchParams({
    siteId: q.siteId,
    from: q.from,
    to: q.to,
    locale: q.locale,
  });
  return `/api/reports/temperature.pdf?${params.toString()}`;
}

/** Why a report download failed, as the panel shows it. */
export type ReportFailureKind = 'tooLarge' | 'forbidden' | 'notFound' | 'rateLimited' | 'other';

export interface ReportFailure {
  kind: ReportFailureKind;
  /** The API's own message (`{ statusCode, code, message }`), when it sent one. */
  message: string | null;
}

export function failureKind(status: number): ReportFailureKind {
  if (status === 422) return 'tooLarge';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'notFound';
  if (status === 429) return 'rateLimited';
  return 'other';
}

/**
 * The failure of a non-2xx answer of the report route. A 4xx answer carries the API's message
 * (422: choose a shorter period; 429: try again later); a missing or unreadable body, and any 5xx,
 * leave it null so the panel falls back to its own text.
 */
export async function readReportFailure(
  res: Pick<Response, 'status' | 'json'>,
): Promise<ReportFailure> {
  let message: string | null = null;
  if (res.status >= 400 && res.status < 500) {
    try {
      const body = (await res.json()) as { message?: unknown };
      if (typeof body.message === 'string' && body.message.trim() !== '') message = body.message;
    } catch {
      // not JSON: the fallback text applies
    }
  }
  return { kind: failureKind(res.status), message };
}

/** The file name of a `Content-Disposition: attachment; filename="..."` header, if it is a safe one. */
export function filenameFromDisposition(header: string | null): string | null {
  const m = header ? /filename="([A-Za-z0-9._-]+)"/.exec(header) : null;
  return m ? m[1]! : null;
}
