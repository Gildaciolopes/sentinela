import { describe, expect, it } from 'vitest';
import {
  CONFIG_RESEND_AFTER_MS,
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
  ...over,
});

describe('configState', () => {
  it('none without a row, pending until answered', () => {
    expect(configState(null)).toBe('none');
    expect(configState(row())).toBe('pending');
  });
  it('applied only for the desired version; a newer desired version is pending again', () => {
    expect(configState(row({ appliedVersion: 3, appliedAt: T }))).toBe('applied');
    expect(configState(row({ appliedVersion: 2, appliedAt: T }))).toBe('pending');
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
  it('prefers the applied values, else the desired ones', () => {
    const applied = { ...values, probes: [{ ...values.probes[0]!, highC: 6, lowC: null }] };
    expect(limitsFromConfig({ values, appliedValues: applied })).toEqual({
      highC: 6,
      lowC: null,
    });
    expect(limitsFromConfig({ values, appliedValues: null })).toEqual({ highC: 5, lowC: -2 });
    expect(limitsFromConfig(null)).toBeNull();
    expect(limitsFromConfig({ values: 'garbage', appliedValues: null })).toBeNull();
  });
});

describe('shouldSendConfig', () => {
  const sentAgo = (ms: number) => new Date(T.getTime() - ms);
  const base = { version: 3, appliedVersion: null, lastResultVersion: null, lastSentAt: null };
  it('sends to an online device that was never sent to', () => {
    expect(shouldSendConfig(base, true, T)).toBe(true);
  });
  it('never to an offline device', () => {
    expect(shouldSendConfig(base, false, T)).toBe(false);
  });
  it('waits 30 s between sends', () => {
    const recent = { ...base, lastSentAt: sentAgo(CONFIG_RESEND_AFTER_MS - 1) };
    expect(shouldSendConfig(recent, true, T)).toBe(false);
    expect(
      shouldSendConfig({ ...base, lastSentAt: sentAgo(CONFIG_RESEND_AFTER_MS) }, true, T),
    ).toBe(true);
  });
  it('stops once the device answered for this version, whatever the answer', () => {
    expect(shouldSendConfig({ ...base, appliedVersion: 3 }, true, T)).toBe(false);
    expect(shouldSendConfig({ ...base, lastResultVersion: 3 }, true, T)).toBe(false);
    expect(shouldSendConfig({ ...base, appliedVersion: 2, lastResultVersion: 2 }, true, T)).toBe(
      true,
    );
  });
  it('never sends version 0', () => {
    expect(shouldSendConfig({ ...base, version: 0 }, true, T)).toBe(false);
  });
});
