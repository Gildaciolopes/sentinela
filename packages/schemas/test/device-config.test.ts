import { describe, expect, it } from 'vitest';
import { UpdateDeviceConfigSchema, defaultDeviceConfig } from '../src/index.js';

describe('UpdateDeviceConfigSchema', () => {
  const body = defaultDeviceConfig(1);

  it('takes the configuration alone, or with the version the form was loaded with', () => {
    expect(UpdateDeviceConfigSchema.safeParse(body).success).toBe(true);
    const r = UpdateDeviceConfigSchema.safeParse({ ...body, expectedVersion: 3 });
    expect(r.success && r.data.expectedVersion).toBe(3);
  });

  it('rejects a negative or fractional expectedVersion', () => {
    expect(UpdateDeviceConfigSchema.safeParse({ ...body, expectedVersion: -1 }).success).toBe(
      false,
    );
    expect(UpdateDeviceConfigSchema.safeParse({ ...body, expectedVersion: 1.5 }).success).toBe(
      false,
    );
  });

  it('keeps the protocol range checks', () => {
    const bad = { ...body, probes: [{ ...body.probes[0]!, highC: 500 }] };
    const r = UpdateDeviceConfigSchema.safeParse(bad);
    expect(r.success).toBe(false);
    expect(!r.success && r.error.issues[0]!.path).toEqual(['probes', 0, 'highC']);
  });
});
