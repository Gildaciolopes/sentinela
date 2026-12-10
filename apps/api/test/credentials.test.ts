import { DeviceIdSchema } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';
import {
  generateClaimCode,
  generateDeviceId,
  generateMqttPassword,
  hashClaimCode,
  hashesEqual,
  normalizeClaimCode,
} from '../src/devices/credentials.js';

describe('device credentials', () => {
  it('device ids match the shared schema and do not repeat', () => {
    const ids = new Set(Array.from({ length: 200 }, generateDeviceId));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(DeviceIdSchema.safeParse(id).success).toBe(true);
  });

  it('claim codes are XXXX-XXXX-XXXX with no look-alike characters', () => {
    for (let i = 0; i < 200; i++) {
      expect(generateClaimCode()).toMatch(
        /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/,
      );
    }
  });

  it('MQTT passwords are 24 random bytes in base64url', () => {
    const a = generateMqttPassword();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(generateMqttPassword()).not.toBe(a);
  });

  it('claim codes compare case-insensitively and trimmed, by SHA-256', () => {
    expect(normalizeClaimCode('  ab-12 ')).toBe('AB-12');
    expect(hashClaimCode('claim-sim-door-01')).toBe(hashClaimCode(' CLAIM-SIM-DOOR-01'));
    expect(hashClaimCode('x')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashesEqual(hashClaimCode('a'), hashClaimCode('a'))).toBe(true);
    expect(hashesEqual(hashClaimCode('a'), hashClaimCode('b'))).toBe(false);
    expect(hashesEqual('zz', hashClaimCode('a'))).toBe(false);
  });
});
