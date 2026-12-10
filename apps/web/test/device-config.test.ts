import { describe, expect, it } from 'vitest';

import {
  buildConfig,
  firstErrorKey,
  isDirty,
  parseNumber,
  probeWarnings,
  toForm,
  type Desired,
} from '../src/lib/device-config';

const desired: Desired = {
  probes: [
    { highC: 5, lowC: null, hysteresisC: 1, raiseDelayS: 600, clearDelayS: 60 },
    { highC: 8, lowC: -20, hysteresisC: 1.5, raiseDelayS: 900, clearDelayS: 60 },
  ],
  doorMaxOpenS: 300,
  powerLossDelayS: 30,
  faultDelayS: 120,
  telemetryIntervalS: 45,
  version: 2,
  updatedAt: null,
  updatedBy: null,
};

describe('parseNumber', () => {
  it('accepts a decimal comma and rejects text', () => {
    expect(parseNumber('3,5')).toBe(3.5);
    expect(parseNumber(' -18.25 ')).toBe(-18.25);
    expect(parseNumber('')).toBeNaN();
    expect(parseNumber('abc')).toBeNaN();
    expect(parseNumber('1e3')).toBeNaN();
  });
});

describe('toForm / buildConfig', () => {
  it('round-trips the desired configuration and keeps the fields the form hides', () => {
    const { config, errors } = buildConfig(toForm(desired), desired);
    expect(errors).toEqual({});
    expect(config).toEqual({
      probes: desired.probes,
      doorMaxOpenS: 300,
      powerLossDelayS: 30,
      faultDelayS: 120,
      telemetryIntervalS: 45,
    });
  });

  it('a disabled low limit is sent as null whatever the field holds', () => {
    const form = toForm(desired);
    form.probes[1]!.lowEnabled = false;
    expect(buildConfig(form, desired).config?.probes[1]?.lowC).toBeNull();
  });

  it('reports non-numbers and non-integers per field', () => {
    const form = toForm(desired);
    form.probes[0]!.high = 'abc';
    form.probes[0]!.raise = '1.5';
    form.door = '';
    const { config, errors } = buildConfig(form, desired);
    expect(config).toBeNull();
    expect(errors).toEqual({
      'high-0': { code: 'number' },
      'raise-0': { code: 'integer' },
      door: { code: 'number' },
    });
    expect(firstErrorKey(form, errors)).toBe('high-0');
  });

  it('uses validateDeviceConfig: ranges, precision and low versus high', () => {
    const form = toForm(desired);
    form.probes[0]!.high = '130';
    form.probes[0]!.hyst = '0,001';
    form.probes[1]!.low = '7';
    form.power = '0';
    const { errors } = buildConfig(form, desired);
    expect(errors['high-0']).toEqual({ code: 'range', min: -55, max: 125 });
    expect(errors['hyst-0']).toEqual({ code: 'range', min: 0.01, max: 20 });
    expect(errors['low-1']).toEqual({ code: 'low_vs_high' });
    expect(errors['power']).toEqual({ code: 'range', min: 1, max: 3600 });
  });

  it('flags a value with more than 2 decimals', () => {
    const form = toForm(desired);
    form.probes[0]!.high = '5.123';
    expect(buildConfig(form, desired).errors['high-0']).toEqual({ code: 'precision' });
  });

  it('isDirty tells an edit from the saved state', () => {
    const form = toForm(desired);
    expect(isDirty(form, desired)).toBe(false);
    form.door = '400';
    expect(isDirty(form, desired)).toBe(true);
  });
});

describe('probeWarnings', () => {
  const probe = toForm(desired).probes[0]!; // high 5, raise 600
  it('none for sensible values', () => {
    expect(probeWarnings(probe, 4)).toEqual([]);
    expect(probeWarnings(probe, null)).toEqual([]);
  });
  it('a raise delay over 2 h', () => {
    expect(probeWarnings({ ...probe, raise: '7200' }, null)).toEqual([]);
    expect(probeWarnings({ ...probe, raise: '7201' }, null)).toEqual(['delay']);
  });
  it('a high limit more than 15 C above the latest reading', () => {
    expect(probeWarnings({ ...probe, high: '20' }, 5)).toEqual([]); // exactly 15 above
    expect(probeWarnings({ ...probe, high: '20,5' }, 5)).toEqual(['limit']);
    expect(probeWarnings({ ...probe, high: '40' }, null)).toEqual([]); // no reading, no hint
  });
  it('both, and no hint for fields that are not numbers yet', () => {
    expect(probeWarnings({ ...probe, high: '60', raise: '9000' }, 4)).toEqual(['delay', 'limit']);
    expect(probeWarnings({ ...probe, high: 'x', raise: '' }, 4)).toEqual([]);
  });
});
