import type { DiagnosisOutput, QuestionOutput, WeeklyReportOutput } from '@sentinela/schemas';
import type { DeviceCtx, DiagnosisTrigger, HelpCtx, SiteCtx, WeeklyCtx } from './context.js';
import { promptText } from './sanitize.js';

/**
 * Deterministic fact checks on a parsed model answer, against the facts the model was given
 * (context.ts). They are conservative on purpose: only the structured fields of the output schema
 * are compared (a name, an urgency, a list length), never the free text, so a check that fails
 * means the answer contradicts the facts, not that it was worded differently. A failing check
 * makes the answer unusable: the runner escalates once, and a second failure is stored as
 * `failed` with reason `fact_check`. They never run in fixture mode (recorded answers are not
 * written against live facts).
 *
 * A check returns null when the answer is consistent with the facts, else a short reason code
 * (no names or other data from the tenant, so it is safe to log).
 */
export type FactCheck<T> = (output: T) => string | null;

/** Stored as the failure reason when the answer to the escalated call fails a fact check too. */
export const FACT_CHECK_REASON = 'fact_check';

/** Names compare case-, accent- and space-insensitively (the prompt shows the sanitised name). */
const norm = (s: string): string =>
  promptText(s, 400).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** True when the written name is one of the known names (equal, or one contains the other). */
function knownName(written: string, known: readonly string[]): boolean {
  const w = norm(written);
  if (w === '') return false;
  return known.some((k) => {
    const n = norm(k);
    return n !== '' && (n === w || n.includes(w) || w.includes(n));
  });
}

/** Alarm codes whose open alarm means stock is at risk: "no action needed" cannot describe them. */
const CRITICAL_CODES: ReadonlySet<string> = new Set(['TEMP_HIGH', 'TEMP_LOW', 'POWER_LOSS']);

/**
 * Diagnosis: while the alarm that triggered it is still open and of a stock-risk kind
 * (temperature out of range, power loss), the urgency cannot be `low`.
 */
export function checkDiagnosis(
  output: DiagnosisOutput,
  trigger: DiagnosisTrigger,
  device: DeviceCtx,
): string | null {
  if (CRITICAL_CODES.has(trigger.code) && output.urgency === 'low') {
    const open = device.alarms.some(
      (a) => a.code === trigger.code && a.channel === trigger.channel && a.closedAt === null,
    );
    if (open) return 'urgency_low_with_open_critical_alarm';
  }
  return null;
}

/**
 * Weekly report: every equipment line and every risk names a device of the site, a device appears
 * at most once, there are no more lines than devices, and a `high` or `critical` risk needs a
 * fact behind it (an alarm in the week, or a daily reading beyond the limits in force).
 */
export function checkWeekly(output: WeeklyReportOutput, ctx: WeeklyCtx): string | null {
  const names = ctx.devices.map((d) => d.name);
  if (output.equipment.length > ctx.devices.length) return 'more_equipment_than_devices';
  const seen = new Set<string>();
  for (const e of output.equipment) {
    if (!knownName(e.name, names)) return 'unknown_equipment';
    const key = norm(e.name);
    if (seen.has(key)) return 'duplicate_equipment';
    seen.add(key);
  }
  for (const r of output.risks) {
    // An empty name is a site-wide risk.
    if (r.equipment.trim() !== '' && !knownName(r.equipment, names))
      return 'unknown_risk_equipment';
  }
  if (output.risks.some((r) => r.urgency === 'high' || r.urgency === 'critical')) {
    const anyFact = ctx.devices.some(
      (d) =>
        d.alarms.length > 0 ||
        d.daily.some((row) => {
          const limit = d.limits?.find((l) => l.probe === row.probe);
          return (
            limit !== undefined &&
            (row.maxC > limit.highC || (limit.lowC !== null && row.minC < limit.lowC))
          );
        }),
    );
    if (!anyFact) return 'urgent_risk_without_facts';
  }
  return null;
}

/** Question: `usedData` lists data the answer used, so it must be empty when there was none. */
export function checkQuestion(
  output: QuestionOutput,
  _site: SiteCtx,
  device: DeviceCtx,
): string | null {
  const hasData =
    device.daily.length > 0 ||
    device.events.length > 0 ||
    device.alarms.length > 0 ||
    device.limits !== null;
  if (!hasData && output.usedData.length > 0) return 'used_data_without_data';
  return null;
}

/** Checkout help: same rule, against the price list and the configurator the person had. */
export function checkHelp(output: QuestionOutput, ctx: HelpCtx): string | null {
  if (ctx.tiers.length === 0 && ctx.quote === null && output.usedData.length > 0) {
    return 'used_data_without_data';
  }
  return null;
}
