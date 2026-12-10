import { describe, expect, it } from 'vitest';
import {
  CONFIG_RESEND_AFTER_MS,
  configResendDelayMs,
  configState,
  limitsFromConfig,
  nextConfigVersion,
  readValues,
  shouldSendConfig,
  toConfigView,
  type ConfigRow,
} from '../src/devices/config-logic.js';

const values = {
  probes: [{ highC: 5, lowC: -2, hysteresisC: 1, raiseDelayS: 600, clearDelayS: 60 }],
  doorMaxOpenS: 300,
  powerLossDelayS: 30,
  faultDelayS: 120,
  telemetryIntervalS: 60,
};
const T = new Date('2026-12-10T12:00:00Z');
const row = (over: Partial<ConfigRow> = {}): ConfigRow => ({
  version: 3,
  values,
  updatedAt: T,
  updatedBy: { name: 'Owner' },
  appliedVersion: null,
  appliedAt: null,
  appliedValues: null,
  lastResultVersion: null,
  lastResult: null,
  lastResultAt: null,
  lastSentAt: null,
  sendAttempts: 0,
  deviceConfigVersion: 0,
  ...over,
});

describe('configState', () => {
  it('none without a row, pending until answered', () => {
    expect(configState(null)).toBe('none');
    expect(configState(row())).toBe('pending');
  });
  it('applied only for the desired version; a newer desired version is pending again', () => {
    expect(configState(row({ appliedVersion: 3, appliedAt: T, deviceConfigVersion: 3 }))).toBe(
      'applied',
    );
    expect(configState(row({ appliedVersion: 2, appliedAt: T, deviceConfigVersion: 2 }))).toBe(
      'pending',
    );
  });
  it('pending again when the device reports another version than the applied one (reboot)', () => {
    expect(configState(row({ appliedVersion: 3, appliedAt: T, deviceConfigVersion: 0 }))).toBe(
      'pending',
    );
  });
  it('rejected only when the refused version is the desired one', () => {
    expect(configState(row({ lastResult: 'REJECTED', lastResultVersion: 3 }))).toBe('rejected');
    expect(configState(row({ lastResult: 'REJECTED', lastResultVersion: 2 }))).toBe('pending');
  });
});

describe('toConfigView', () => {
  it('serves the device defaults before any configuration', () => {
    const v = toConfigView(null, 2, true);
    expect(v.state).toBe('none');
    expect(v.desired.version).toBe(0);
    expect(v.desired.probes).toHaveLength(2);
    expect(v.desired.probes[0]).toMatchObject({ highC: 8, lowC: null });
    expect(v.applied).toBeNull();
    expect(v.lastResult).toBeNull();
    expect(v.hasDoor).toBe(true);
  });
  it('serves the row with its answers', () => {
    const v = toConfigView(
      row({
        appliedVersion: 2,
        appliedAt: T,
        deviceConfigVersion: 2,
        lastResult: 'REJECTED',
        lastResultVersion: 3,
        lastResultAt: T,
      }),
      2,
      false,
    );
    expect(v.state).toBe('rejected');
    expect(v.desired).toMatchObject({ version: 3, updatedBy: 'Owner' });
    expect(v.desired.probes).toHaveLength(2); // padded to the probe count
    expect(v.applied).toEqual({ version: 2, appliedAt: T.toISOString() });
    expect(v.lastResult).toEqual({ version: 3, result: 'rejected', at: T.toISOString() });
  });
  it('falls back to defaults when the stored JSON is unreadable', () => {
    expect(readValues({ nope: true }, 1).probes[0]).toMatchObject({ highC: 8 });
  });
});

describe('nextConfigVersion', () => {
  it('goes above the desired version and above what the device reports', () => {
    expect(nextConfigVersion(null, 0)).toBe(1);
    expect(nextConfigVersion(4, 2)).toBe(5);
    expect(nextConfigVersion(1, 9)).toBe(10);
  });
});

describe('limitsFromConfig', () => {
  const applied = { ...values, probes: [{ ...values.probes[0]!, highC: 6, lowC: null }] };
  it('uses the applied values while the device runs the applied version', () => {
    expect(
      limitsFromConfig({ appliedValues: applied, appliedVersion: 2, deviceConfigVersion: 2 }),
    ).toEqual({ highC: 6, lowC: null });
  });
  it('none when the device runs another version, or nothing was applied (never desired values)', () => {
    expect(
      limitsFromConfig({ appliedValues: applied, appliedVersion: 2, deviceConfigVersion: 3 }),
    ).toBeNull();
    expect(
      limitsFromConfig({ appliedValues: applied, appliedVersion: 2, deviceConfigVersion: 0 }),
    ).toBeNull();
    expect(
      limitsFromConfig({ appliedValues: null, appliedVersion: null, deviceConfigVersion: 0 }),
    ).toBeNull();
    expect(limitsFromConfig(null)).toBeNull();
    expect(
      limitsFromConfig({ appliedValues: 'garbage', appliedVersion: 2, deviceConfigVersion: 2 }),
    ).toBeNull();
  });
});

describe('configResendDelayMs', () => {
  it('30 s, 60 s, 120 s ... capped at 10 min', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map(configResendDelayMs)).toEqual([
      30_000, 30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000,
    ]);
  });
});

describe('shouldSendConfig', () => {
  const sentAgo = (ms: number) => new Date(T.getTime() - ms);
  const base = {
    version: 3,
    appliedVersion: null,
    lastResult: null,
    lastResultVersion: null,
    lastSentAt: null,
    sendAttempts: 0,
    deviceConfigVersion: 0,
  } satisfies Parameters<typeof shouldSendConfig>[0];
  it('sends to an online device that was never sent to', () => {
    expect(shouldSendConfig(base, true, T)).toBe(true);
  });
  it('never to an offline device', () => {
    expect(shouldSendConfig(base, false, T)).toBe(false);
  });
  it('waits 30 s after the first send', () => {
    const recent = { ...base, sendAttempts: 1, lastSentAt: sentAgo(CONFIG_RESEND_AFTER_MS - 1) };
    expect(shouldSendConfig(recent, true, T)).toBe(false);
    expect(
      shouldSendConfig(
        { ...base, sendAttempts: 1, lastSentAt: sentAgo(CONFIG_RESEND_AFTER_MS) },
        true,
        T,
      ),
    ).toBe(true);
  });
  it('backs off for a device that never answers, up to 10 min', () => {
    const at = (attempts: number, ms: number) =>
      shouldSendConfig({ ...base, sendAttempts: attempts, lastSentAt: sentAgo(ms) }, true, T);
    expect(at(2, 59_999)).toBe(false);
    expect(at(2, 60_000)).toBe(true);
    expect(at(3, 119_999)).toBe(false);
    expect(at(3, 120_000)).toBe(true);
    expect(at(40, 599_999)).toBe(false);
    expect(at(40, 600_000)).toBe(true);
  });
  it('stops once the device runs this version', () => {
    expect(shouldSendConfig({ ...base, appliedVersion: 3, deviceConfigVersion: 3 }, true, T)).toBe(
      false,
    );
  });
  it('resends when the HELLO reports another version than the applied one (reboot)', () => {
    expect(shouldSendConfig({ ...base, appliedVersion: 3, deviceConfigVersion: 0 }, true, T)).toBe(
      true,
    );
  });
  it('stops after a rejection of this version, not of an older one', () => {
    expect(
      shouldSendConfig({ ...base, lastResult: 'REJECTED', lastResultVersion: 3 }, true, T),
    ).toBe(false);
    expect(
      shouldSendConfig({ ...base, lastResult: 'REJECTED', lastResultVersion: 2 }, true, T),
    ).toBe(true);
  });
  it('never sends version 0', () => {
    expect(shouldSendConfig({ ...base, version: 0 }, true, T)).toBe(false);
  });
});
