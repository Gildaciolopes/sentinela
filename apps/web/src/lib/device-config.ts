import {
  CONFIG_LIMITS,
  validateDeviceConfig,
  type DeviceConfig,
  type DeviceConfigView,
} from '@sentinela/schemas';

/** Form state of the "Limites" panel and its client-side validation (same rules as the API). */

export interface ProbeForm {
  high: string;
  lowEnabled: boolean;
  low: string;
  hyst: string;
  raise: string;
  clear: string;
}

export interface ConfigForm {
  probes: ProbeForm[];
  door: string;
  power: string;
}

export type Desired = DeviceConfigView['desired'];

/** Plain-text number without a trailing ".0" so the field reads as the owner typed it. */
const text = (n: number): string => String(n);

export function toForm(desired: Desired): ConfigForm {
  return {
    probes: desired.probes.map((p) => ({
      high: text(p.highC),
      lowEnabled: p.lowC !== null,
      low: p.lowC === null ? '' : text(p.lowC),
      hyst: text(p.hysteresisC),
      raise: text(p.raiseDelayS),
      clear: text(p.clearDelayS),
    })),
    door: text(desired.doorMaxOpenS),
    power: text(desired.powerLossDelayS),
  };
}

export type FieldErrorCode = 'number' | 'integer' | 'range' | 'precision' | 'low_vs_high';

export interface FieldError {
  code: FieldErrorCode;
  min?: number;
  max?: number;
}

/** Accepts "3,5" as well as "3.5"; anything else that is not a finite number is NaN. */
export function parseNumber(value: string): number {
  const v = value.trim().replace(',', '.');
  return v === '' || !/^-?\d+(\.\d+)?$/.test(v) ? Number.NaN : Number(v);
}

type LimitName = keyof typeof CONFIG_LIMITS;
const FIELD_OF: Record<string, { prefix: string; limit: LimitName | null }> = {
  highC: { prefix: 'high', limit: 'tempC' },
  lowC: { prefix: 'low', limit: 'tempC' },
  hysteresisC: { prefix: 'hyst', limit: 'hysteresisC' },
  raiseDelayS: { prefix: 'raise', limit: 'raiseDelayS' },
  clearDelayS: { prefix: 'clear', limit: 'clearDelayS' },
};
const TOP_OF: Record<string, { field: string; limit: LimitName }> = {
  doorMaxOpenS: { field: 'door', limit: 'doorMaxOpenS' },
  powerLossDelayS: { field: 'power', limit: 'powerLossDelayS' },
};

/** Field key as used in `config-<key>` test ids: `high-0`, `low-1`, `door`, `power`. */
export type FieldKey = string;

export interface BuildResult {
  config: DeviceConfig | null;
  errors: Record<FieldKey, FieldError>;
}

/**
 * Turns the form into a DeviceConfig and validates it with `validateDeviceConfig` (the same code
 * the API runs). The fields the form does not show (fault delay, telemetry interval) keep their
 * current values.
 */
export function buildConfig(form: ConfigForm, base: Desired): BuildResult {
  const errors: Record<FieldKey, FieldError> = {};
  const num = (key: FieldKey, raw: string, integer: boolean): number => {
    const n = parseNumber(raw);
    if (Number.isNaN(n)) errors[key] = { code: 'number' };
    else if (integer && !Number.isInteger(n)) errors[key] = { code: 'integer' };
    return n;
  };
  const probes = form.probes.map((p, i) => ({
    highC: num(`high-${i}`, p.high, false),
    lowC: p.lowEnabled ? num(`low-${i}`, p.low, false) : null,
    hysteresisC: num(`hyst-${i}`, p.hyst, false),
    raiseDelayS: num(`raise-${i}`, p.raise, true),
    clearDelayS: num(`clear-${i}`, p.clear, true),
  }));
  const config: DeviceConfig = {
    probes,
    doorMaxOpenS: num('door', form.door, true),
    powerLossDelayS: num('power', form.power, true),
    faultDelayS: base.faultDelayS,
    telemetryIntervalS: base.telemetryIntervalS,
  };
  if (Object.keys(errors).length > 0) return { config: null, errors };

  for (const issue of validateDeviceConfig(config)) {
    const probe = /^probes\.(\d+)\.(\w+)$/.exec(issue.path);
    let key: FieldKey | null = null;
    let limit: LimitName | null = null;
    if (probe) {
      const field = FIELD_OF[probe[2]!];
      if (field) {
        key = `${field.prefix}-${probe[1]}`;
        limit = field.limit;
      }
    } else {
      const top = TOP_OF[issue.path];
      if (top) {
        key = top.field;
        limit = top.limit;
      }
    }
    if (!key || errors[key]) continue;
    errors[key] =
      issue.code === 'range' && limit
        ? { code: 'range', min: CONFIG_LIMITS[limit].min, max: CONFIG_LIMITS[limit].max }
        : { code: issue.code };
  }
  return Object.keys(errors).length > 0 ? { config: null, errors } : { config, errors };
}

/** True when the form differs from the desired configuration it was built from. */
export function isDirty(form: ConfigForm, desired: Desired): boolean {
  return JSON.stringify(form) !== JSON.stringify(toForm(desired));
}

/** First field of the form that has an error, in reading order, for focus. */
export function firstErrorKey(
  form: ConfigForm,
  errors: Record<FieldKey, FieldError>,
): string | null {
  const order: string[] = [];
  form.probes.forEach((_, i) =>
    order.push(`high-${i}`, `low-${i}`, `hyst-${i}`, `raise-${i}`, `clear-${i}`),
  );
  order.push('door', 'power');
  return order.find((k) => errors[k]) ?? null;
}

/** A raise delay above this is probably a mistake (the alarm would come hours late). */
export const LONG_RAISE_DELAY_S = 2 * 3600;
/** A high limit this far above what the probe reads now will hardly ever fire. */
export const FAR_LIMIT_MARGIN_C = 15;

export type ProbeWarning = 'delay' | 'limit';

/**
 * Non-blocking hints for one probe of the form: a raise delay over 2 h, or a high limit more than
 * 15 C above the probe's latest reading. Unparseable fields give no hint (the validation errors
 * already say what is wrong).
 */
export function probeWarnings(probe: ProbeForm, latestC: number | null): ProbeWarning[] {
  const warnings: ProbeWarning[] = [];
  const raise = parseNumber(probe.raise);
  if (!Number.isNaN(raise) && raise > LONG_RAISE_DELAY_S) warnings.push('delay');
  const high = parseNumber(probe.high);
  if (!Number.isNaN(high) && latestC !== null && high - latestC > FAR_LIMIT_MARGIN_C) {
    warnings.push('limit');
  }
  return warnings;
}
