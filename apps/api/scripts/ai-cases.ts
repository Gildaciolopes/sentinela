import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  diagnosisRequest,
  questionRequest,
  weeklyRequest,
  type DailyRow,
  type DeviceCtx,
} from '../src/ai/context.js';
import type { AiRequest, AiTask } from '../src/ai/client.js';

/**
 * Scenario cases of `pnpm ai:eval` and `pnpm ai:record`: synthetic but realistic devices, built
 * through the SAME context builders the worker uses (src/ai/context.ts). Neither script runs in CI.
 */

const CODES = ['TEMP_HIGH', 'TEMP_LOW', 'POWER_LOSS', 'ANOMALY', 'DOOR_OPEN'] as const;
const date = z.string().transform((s) => new Date(s));

const DeviceSchema = z.object({
  name: z.string(),
  probeCount: z.number().int(),
  hasDoor: z.boolean(),
  fwVersion: z.string().nullable().default('0.9.0'),
  limits: z
    .array(z.object({ probe: z.number().int(), highC: z.number(), lowC: z.number().nullable() }))
    .nullable(),
  /** Generated daily aggregates: `days` days ending the day before `to`, per probe a base and a daily swing. */
  daily: z.object({
    to: z.string(),
    days: z.number().int(),
    probes: z.array(z.object({ base: z.number(), swing: z.number() })),
    /** Days (offset from the end, 0 = last) whose maximum is raised on a probe. */
    spikes: z
      .array(z.object({ back: z.number().int(), probe: z.number().int(), maxC: z.number() }))
      .default([]),
    /** Linear drift of the average per day (°C), to model a slow degradation. */
    driftPerDay: z.number().default(0),
  }),
  alarms: z
    .array(
      z.object({
        code: z.enum(CODES),
        channel: z.number().int(),
        openedAt: date,
        closedAt: date.nullable(),
        peakValue: z.number().nullable(),
        threshold: z.number().nullable(),
        acknowledged: z.boolean().default(false),
      }),
    )
    .default([]),
});

const ExpectSchema = z.object({
  /** The urgencies a sensible answer may have for this scenario. */
  urgency: z.array(z.enum(['low', 'medium', 'high', 'critical'])),
  /** The answer must name one of these (device or probe wording). */
  mentionsAny: z.array(z.string()).default([]),
  causeCategories: z.array(z.string()).optional(),
});

export const CaseSchema = z.object({
  id: z.string(),
  task: z.enum(['diagnosis', 'weekly_report', 'question']),
  /** Fixture file `<task>-<fixtureCase>.json` that `ai:record` rewrites from this case. */
  fixtureCase: z.string().optional(),
  site: z.object({ name: z.string(), timezone: z.string() }),
  device: DeviceSchema,
  trigger: z
    .object({
      code: z.enum(CODES),
      channel: z.number().int(),
      openedAt: date,
      peakValue: z.number().nullable(),
      threshold: z.number().nullable(),
    })
    .optional(),
  question: z.string().optional(),
  now: date.optional(),
  expect: ExpectSchema,
});
export type EvalCase = z.infer<typeof CaseSchema>;

export const casesDir = (): string => resolve(process.cwd(), 'eval/cases');

export function loadCases(dir = casesDir()): EvalCase[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => CaseSchema.parse(JSON.parse(readFileSync(join(dir, f), 'utf8'))));
}

function dailyRows(d: EvalCase['device']['daily']): DailyRow[] {
  const end = new Date(`${d.to}T00:00:00Z`).getTime();
  const rows: DailyRow[] = [];
  for (let back = d.days - 1; back >= 0; back -= 1) {
    const day = new Date(end - (back + 1) * 86_400_000).toISOString().slice(0, 10);
    d.probes.forEach((p, probe) => {
      const avg = p.base + d.driftPerDay * (d.days - 1 - back);
      const spike = d.spikes.find((s) => s.back === back && s.probe === probe);
      rows.push({
        day,
        probe,
        minC: Math.round((avg - p.swing) * 10) / 10,
        avgC: Math.round(avg * 10) / 10,
        maxC: spike ? spike.maxC : Math.round((avg + p.swing) * 10) / 10,
        readings: 1440,
      });
    });
  }
  return rows;
}

export function deviceOf(c: EvalCase): DeviceCtx {
  const d = c.device;
  return {
    name: d.name,
    probeCount: d.probeCount,
    hasDoor: d.hasDoor,
    fwVersion: d.fwVersion,
    limits: d.limits,
    daily: dailyRows(d.daily),
    events: d.alarms.flatMap((a) => [
      {
        code: a.code,
        channel: a.channel,
        kind: 'RAISE' as const,
        value: a.peakValue,
        at: a.openedAt,
      },
      ...(a.closedAt
        ? [
            {
              code: a.code,
              channel: a.channel,
              kind: 'CLEAR' as const,
              value: null,
              at: a.closedAt,
            },
          ]
        : []),
    ]),
    alarms: d.alarms,
  };
}

/** The request the worker would send for this case (level 0: the fullest context). */
export function requestOf(c: EvalCase): AiRequest<unknown> {
  const device = deviceOf(c);
  let req: AiRequest<unknown> | null = null;
  if (c.task === 'diagnosis' && c.trigger) {
    req = diagnosisRequest(c.site, device, c.trigger, 0);
  } else if (c.task === 'question' && c.question) {
    req = questionRequest(c.site, device, c.question, c.now ?? new Date(), 0);
  } else if (c.task === 'weekly_report') {
    const weekEnd = c.device.daily.to;
    const start = new Date(new Date(`${weekEnd}T00:00:00Z`).getTime() - 7 * 86_400_000);
    req = weeklyRequest(
      { site: c.site, weekStart: start.toISOString().slice(0, 10), weekEnd, devices: [device] },
      0,
    );
  }
  if (!req) throw new Error(`case ${c.id}: incomplete for task ${c.task}`);
  return req;
}

/** Output tokens assumed by the pre-run estimate (they include the model's thinking). */
export const ASSUMED_OUTPUT_TOKENS: Record<AiTask, number> = {
  diagnosis: 3000,
  weekly_report: 5000,
  question: 2000,
  help: 1500,
};
