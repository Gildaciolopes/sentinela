import type { Lead } from '@sentinela/schemas';

/**
 * One CSV cell. Cells that a spreadsheet would read as a formula (start with = + - @, tab or CR)
 * get a leading apostrophe; cells with a comma, quote or line break are quoted, quotes doubled.
 */
export function csvCell(value: string | number | null): string {
  if (value === null) return '';
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const COLUMNS = [
  'id',
  'kind',
  'name',
  'email',
  'businessType',
  'units',
  'city',
  'message',
  'locale',
  'confirmedAt',
  'createdAt',
] as const;

export function leadsToCsv(leads: readonly Lead[]): string {
  const rows = leads.map((l) => COLUMNS.map((c) => csvCell(l[c])).join(','));
  return [COLUMNS.join(','), ...rows].join('\r\n') + '\r\n';
}
