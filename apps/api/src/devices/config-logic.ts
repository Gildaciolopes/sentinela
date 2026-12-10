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
/** A device that never answers is retried ever less often, up to this long between sends. */
export const CONFIG_RESEND_MAX_MS = 600_000;
/** config_version is a u32 on the wire; the server never goes beyond it. */
export const MAX_CONFIG_VERSION = 0xffff_ffff;

/**
 * Wait after the `attempts`-th send of a version before sending it again: 30 s, 60 s, 120 s ...
 * capped at 10 minutes. The attempt count resets on any CONFIG_RESULT and on every new PUT.
 * (device-directory.ts findConfigDue repeats this formula in SQL.)
 */
export function configResendDelayMs(attempts: number): number {
  const doublings = Math.min(Math.max(attempts, 1) - 1, 5);
  return Math.min(CONFIG_RESEND_AFTER_MS * 2 ** doublings, CONFIG_RESEND_MAX_MS);
}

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
  /** Sends of the desired version since the last answer or change. */
  sendAttempts: number;
  /** Device.configVersion: what the device said it runs in its last HELLO (or applied result). */
  deviceConfigVersion: number;
}

/** A BIGINT column read through Prisma (bigint) or a test fake (number). */
export const toNumber = (v: bigint | number): number => Number(v);

/** The DeviceConfig columns as Prisma returns them (BIGINT versions). */
export interface DbConfigRow {
  version: bigint | number;
  values: unknown;
  updatedAt: Date;
  updatedBy?: { name: string } | null;
  appliedVersion: bigint | number | null;
  appliedAt: Date | null;
  appliedValues: unknown;
  lastResultVersion: bigint | number | null;
  lastResult: 'APPLIED' | 'REJECTED' | 'STALE' | null;
  lastResultAt: Date | null;
  lastSentAt: Date | null;
  sendAttempts: number;
}

/** Converts the BIGINT columns at the boundary; every rule below works on plain numbers. */
export function toConfigRow(row: DbConfigRow, deviceConfigVersion: bigint | number): ConfigRow {
  return {
    ...row,
    version: toNumber(row.version),
    appliedVersion: row.appliedVersion === null ? null : toNumber(row.appliedVersion),
    lastResultVersion: row.lastResultVersion === null ? null : toNumber(row.lastResultVersion),
    deviceConfigVersion: toNumber(deviceConfigVersion),
  };
}

const RESULT_NAME = { APPLIED: 'applied', REJECTED: 'rejected', STALE: 'stale' } as const;
export const resultName = (r: 'APPLIED' | 'REJECTED' | 'STALE'): ConfigResult => RESULT_NAME[r];
export const resultKind = (r: ConfigResult): 'APPLIED' | 'REJECTED' | 'STALE' =>
  r === 'applied' ? 'APPLIED' : r === 'rejected' ? 'REJECTED' : 'STALE';

/**
 * applied: the device confirmed the desired version and still reports it (a reboot that lost it
 * shows in the next HELLO and makes the state pending again); rejected: it refused it; else pending.
 */
export function configState(row: ConfigRow | null): DeviceConfigState {
  if (!row) return 'none';
  if (row.appliedVersion === row.version && row.deviceConfigVersion === row.version) {
    return 'applied';
  }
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

/**
 * The next config_version: above both what the owner last wanted and what the device runs. The
 * caller must refuse a result above MAX_CONFIG_VERSION (the u32 of the wire).
 */
export function nextConfigVersion(desiredVersion: number | null, reportedVersion: number): number {
  return Math.max(desiredVersion ?? 0, reportedVersion) + 1;
}

export interface ConfigLimits {
  highC: number;
  /** null = the low limit is disabled. */
  lowC: number | null;
}

/**
 * Probe 1 limits from the configuration the device is running: the applied values, but only while
 * the device still reports that applied version. Desired values that are pending or were rejected
 * are never used (the device does not run them). Anything else has none, so the caller falls back
 * to the thresholds of the device's alarms.
 */
export function limitsFromConfig(
  row:
    Pick<ConfigRow, 'appliedValues' | 'appliedVersion' | 'deviceConfigVersion'> | null | undefined,
): ConfigLimits | null {
  if (!row || row.appliedVersion === null || row.deviceConfigVersion !== row.appliedVersion) {
    return null;
  }
  const parsed = DeviceConfigBaseSchema.safeParse(row.appliedValues);
  const probe = parsed.success ? parsed.data.probes[0] : undefined;
  return probe ? { highC: probe.highC, lowC: probe.lowC } : null;
}

/**
 * The limits of every probe slot under the same rule as {@link limitsFromConfig}: only a
 * configuration the device confirmed and still reports. null = fall back to the alarms' thresholds.
 */
export function probeLimitsFromConfig(
  row:
    Pick<ConfigRow, 'appliedValues' | 'appliedVersion' | 'deviceConfigVersion'> | null | undefined,
): ConfigLimits[] | null {
  if (!row || row.appliedVersion === null || row.deviceConfigVersion !== row.appliedVersion) {
    return null;
  }
  const parsed = DeviceConfigBaseSchema.safeParse(row.appliedValues);
  return parsed.success ? parsed.data.probes.map((p) => ({ highC: p.highC, lowC: p.lowC })) : null;
}

/**
 * Should the server (re)send the desired configuration now? Only to a device that is online, that
 * has not refused this version, and that does not run it yet (no confirmation, or its HELLO
 * reports another version, e.g. after a reboot). Not more often than the backoff allows.
 */
export function shouldSendConfig(
  row: Pick<
    ConfigRow,
    | 'version'
    | 'appliedVersion'
    | 'lastResult'
    | 'lastResultVersion'
    | 'lastSentAt'
    | 'sendAttempts'
    | 'deviceConfigVersion'
  >,
  online: boolean,
  now: Date,
): boolean {
  if (!online || row.version <= 0) return false;
  if (row.lastResult === 'REJECTED' && row.lastResultVersion === row.version) return false;
  if (row.appliedVersion === row.version && row.deviceConfigVersion === row.version) return false;
  return (
    !row.lastSentAt ||
    now.getTime() - row.lastSentAt.getTime() >= configResendDelayMs(row.sendAttempts)
  );
}
