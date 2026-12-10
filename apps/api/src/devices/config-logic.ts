import {
  DeviceConfigBaseSchema,
  defaultDeviceConfig,
  type ConfigResult,
  type DeviceConfig,
  type DeviceConfigState,
  type DeviceConfigView,
} from '@sentinela/schemas';

/** Pure rules of remote configuration, shared by the API and the worker. */

export const CONFIG_QUEUE = 'device-config';
/** A CONFIG is sent again when no CONFIG_RESULT came back within this long. */
export const CONFIG_RESEND_AFTER_MS = 30_000;
export const CONFIG_SWEEP_EVERY_MS = 30_000;

/** The row fields the rules need (a DeviceConfig row, or what a test builds). */
export interface ConfigRow {
  version: number;
  values: unknown;
  updatedAt: Date;
  updatedBy?: { name: string } | null;
  appliedVersion: number | null;
  appliedAt: Date | null;
  appliedValues: unknown;
  lastResultVersion: number | null;
  lastResult: 'APPLIED' | 'REJECTED' | 'STALE' | null;
  lastResultAt: Date | null;
  lastSentAt: Date | null;
}

const RESULT_NAME = { APPLIED: 'applied', REJECTED: 'rejected', STALE: 'stale' } as const;
export const resultName = (r: 'APPLIED' | 'REJECTED' | 'STALE'): ConfigResult => RESULT_NAME[r];
export const resultKind = (r: ConfigResult): 'APPLIED' | 'REJECTED' | 'STALE' =>
  r === 'applied' ? 'APPLIED' : r === 'rejected' ? 'REJECTED' : 'STALE';

/** applied: the device runs the desired version; rejected: it refused it; else pending. */
export function configState(row: ConfigRow | null): DeviceConfigState {
  if (!row) return 'none';
  if (row.appliedVersion === row.version) return 'applied';
  if (row.lastResult === 'REJECTED' && row.lastResultVersion === row.version) return 'rejected';
  return 'pending';
}

/** Stored JSON back to a DeviceConfig, padded with defaults up to `probeCount` probes. */
export function readValues(raw: unknown, probeCount: number): DeviceConfig {
  const parsed = DeviceConfigBaseSchema.safeParse(raw);
  const base = defaultDeviceConfig(probeCount);
  if (!parsed.success) return base;
  const probes = [...parsed.data.probes];
  while (probes.length < probeCount) probes.push(base.probes[probes.length]!);
  return { ...parsed.data, probes: probes.slice(0, Math.max(probeCount, 1)) };
}

export function toConfigView(
  row: ConfigRow | null,
  probeCount: number,
  hasDoor: boolean,
): DeviceConfigView {
  if (!row) {
    return {
      desired: { ...defaultDeviceConfig(probeCount), version: 0, updatedAt: null, updatedBy: null },
      applied: null,
      lastResult: null,
      state: 'none',
      hasDoor,
    };
  }
  return {
    desired: {
      ...readValues(row.values, probeCount),
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: row.updatedBy?.name ?? null,
    },
    applied:
      row.appliedVersion !== null && row.appliedAt
        ? { version: row.appliedVersion, appliedAt: row.appliedAt.toISOString() }
        : null,
    lastResult:
      row.lastResult && row.lastResultVersion !== null && row.lastResultAt
        ? {
            version: row.lastResultVersion,
            result: resultName(row.lastResult),
            at: row.lastResultAt.toISOString(),
          }
        : null,
    state: configState(row),
    hasDoor,
  };
}

/** The next config_version: above both what the owner last wanted and what the device runs. */
export function nextConfigVersion(desiredVersion: number | null, reportedVersion: number): number {
  return Math.max(desiredVersion ?? 0, reportedVersion) + 1;
}

export interface ConfigLimits {
  highC: number;
  /** null = the low limit is disabled. */
  lowC: number | null;
}

/**
 * Probe 1 limits from the configuration the device runs (else the desired one). A device that was
 * never configured has none, so the caller falls back to the thresholds of its alarms.
 */
export function limitsFromConfig(
  row: Pick<ConfigRow, 'values' | 'appliedValues'> | null | undefined,
): ConfigLimits | null {
  if (!row) return null;
  for (const raw of [row.appliedValues, row.values]) {
    const parsed = DeviceConfigBaseSchema.safeParse(raw);
    const probe = parsed.success ? parsed.data.probes[0] : undefined;
    if (probe) return { highC: probe.highC, lowC: probe.lowC };
  }
  return null;
}

/**
 * Should the server (re)send the desired configuration now? Only to a device that is online,
 * only while the device has not answered for this version, and not more often than every
 * CONFIG_RESEND_AFTER_MS.
 */
export function shouldSendConfig(
  row: Pick<ConfigRow, 'version' | 'appliedVersion' | 'lastResultVersion' | 'lastSentAt'>,
  online: boolean,
  now: Date,
): boolean {
  if (!online || row.version <= 0) return false;
  if (row.appliedVersion === row.version || row.lastResultVersion === row.version) return false;
  return !row.lastSentAt || now.getTime() - row.lastSentAt.getTime() >= CONFIG_RESEND_AFTER_MS;
}
