import { z } from 'zod';

/** Temperature report (PDF): the query of `GET /api/reports/temperature.pdf`. */

export const REPORT_LOCALES = ['pt-BR', 'en'] as const;
export const ReportLocaleSchema = z.enum(REPORT_LOCALES);
export type ReportLocale = z.infer<typeof ReportLocaleSchema>;

/** Longest period one report covers, both ends included. */
export const MAX_REPORT_DAYS = 31;

const DAY_MS = 86_400_000;

/** A calendar date `YYYY-MM-DD` that exists (no 2026-02-30). */
export const ReportDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
  }, 'not a calendar date');

/** Whole days from `from` to `to`, both included (same day = 1). Dates must be valid. */
export function reportDayCount(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
}

/** `from` and `to` are calendar dates in the site's time zone, both included. */
export const TemperatureReportQuerySchema = z
  .object({
    siteId: z.string().min(1).max(64),
    from: ReportDateSchema,
    to: ReportDateSchema,
    locale: ReportLocaleSchema.default('pt-BR'),
  })
  .superRefine((q, ctx) => {
    const days = reportDayCount(q.from, q.to);
    if (days < 1) ctx.addIssue({ code: 'custom', path: ['to'], message: 'to is before from' });
    else if (days > MAX_REPORT_DAYS) {
      ctx.addIssue({
        code: 'custom',
        path: ['to'],
        message: `the period is at most ${MAX_REPORT_DAYS} days`,
      });
    }
  });
export type TemperatureReportQuery = z.infer<typeof TemperatureReportQuerySchema>;
