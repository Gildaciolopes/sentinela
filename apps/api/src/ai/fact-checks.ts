import type { DiagnosisOutput, QuestionOutput, WeeklyReportOutput } from '@sentinela/schemas';
import type { DeviceCtx, DiagnosisTrigger, HelpCtx, SiteCtx, WeeklyCtx } from './context.js';
import { promptText } from './sanitize.js';

/**
 * Deterministic fact checks on a parsed model answer, against the facts the model was given
 * (context.ts). They are conservative on purpose: only the structured fields of the output schema
 * are compared (a name, an urgency, a list length), never the free text, so a check that fails
 * means the answer contradicts the facts, not that it was worded differently. A failing check
 * makes the answer unusable: the runner escalates once. On the FINAL model (no escalation
 * possible, or the second call) the check is advisory: the schema-valid answer is kept and stored
 * with a `fact_check:<reason>` warning, never failed. They never run in fixture mode (recorded answers are not
 * written against live facts).
 *
 * A check returns null when the answer is consistent with the facts, else a short reason code
 * (no names or other data from the tenant, so it is safe to log).
 */
export type FactCheck<T> = (output: T) => string | null;

/** Prefix of the warning stored with an answer that failed a fact check on the final model. */
export const FACT_CHECK_REASON = 'fact_check';

/** Names compare case-, accent- and space-insensitively (the prompt shows the sanitised name). */
const norm = (s: string): string =>
  promptText(s, 400).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Names a model may give a risk that concerns the whole site, not one device (compared normalised). */
const SITE_WIDE_NAMES: ReadonlySet<string> = new Set([
  '',
  'local',
  'todos os equipamentos',
  'geral',
  'site',
]);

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
 * fact behind it (an alarm in the week, or a daily reading beyond the limits in force). Alarm codes
 * already include `DEVICE_SILENT` (offline) and `PROBE_FAULT`; the context carries no battery or
 * data-gap facts, so there is nothing more to accept. A site-wide risk has an empty equipment name.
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
    // A site-wide risk (empty name, or "local", "geral"...) names no device.
    if (!SITE_WIDE_NAMES.has(norm(r.equipment).trim()) && !knownName(r.equipment, names))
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
