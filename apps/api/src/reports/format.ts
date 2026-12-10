import type { ReportLocale } from '@sentinela/schemas';
import type { ReportStrings } from './strings.js';
import { localParts } from './time.js';

/**
 * Locale formats written out by hand (not `Intl`): the reference PDF must read the same on every
 * Node and ICU build. pt-BR: `14/03/2026 08:00`, decimal comma. en: `14 Mar 2026 08:00`, decimal point.
 */

const pad = (n: number) => String(n).padStart(2, '0');

/** `value` with `digits` decimals in the locale's decimal separator; null prints an em dash. */
export function fmtNumber(locale: ReportLocale, value: number | null, digits = 1): string {
  if (value === null) return '—';
  const factor = 10 ** digits;
  const rounded = Math.round(Math.abs(value) * factor) / factor;
  const text = rounded.toFixed(digits);
  // "-0.0" never prints: a value that rounds to zero is zero.
  const signed = value < 0 && rounded !== 0 ? `-${text}` : text;
  return locale === 'pt-BR' ? signed.replace('.', ',') : signed;
}

/** `YYYY-MM-DD` as a calendar date in the locale. */
export function fmtDate(locale: ReportLocale, s: ReportStrings, date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return locale === 'pt-BR' ? `${pad(d)}/${pad(m)}/${y}` : `${pad(d)} ${s.months[m - 1]} ${y}`;
}

export function fmtWeekday(s: ReportStrings, date: string): string {
  return s.weekdays[new Date(`${date}T00:00:00Z`).getUTCDay()]!;
}

export function fmtTime(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** An instant as local date and time of the site. */
export function fmtDateTime(
  locale: ReportLocale,
  s: ReportStrings,
  ms: number,
  timeZone: string,
): string {
  const p = localParts(ms, timeZone);
  const date = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  return `${fmtDate(locale, s, date)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** `2 h 15 min` / `45 min`, rounded to the minute. */
export function fmtDuration(s: ReportStrings, ms: number): string {
  const total = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m} ${s.minutes}`;
  return m === 0 ? `${h} ${s.hours}` : `${h} ${s.hours} ${m} ${s.minutes}`;
}

/** The file-name slug of a site name: ASCII, lower case, dashes. */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'site';
}
