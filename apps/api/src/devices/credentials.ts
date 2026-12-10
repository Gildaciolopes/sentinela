import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** Unambiguous: no I, O, 0 or 1, so a code read off a label is typed back correctly. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function pick(alphabet: string, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

/** `dev-` + 10 base32 characters; always matches DeviceIdSchema. */
export function generateDeviceId(): string {
  return `dev-${pick(ID_ALPHABET, 10)}`;
}

/** 24 random bytes, base64url (32 characters). */
export function generateMqttPassword(): string {
  return randomBytes(24).toString('base64url');
}

/** `XXXX-XXXX-XXXX` from an unambiguous alphabet. */
export function generateClaimCode(): string {
  return [pick(CODE_ALPHABET, 4), pick(CODE_ALPHABET, 4), pick(CODE_ALPHABET, 4)].join('-');
}

/** Codes are compared case-insensitively and ignoring surrounding spaces. */
export function normalizeClaimCode(code: string): string {
  return code.trim().toUpperCase();
}

/** SHA-256 hex of the normalized claim code (the only form that is stored). */
export function hashClaimCode(code: string): string {
  return createHash('sha256').update(normalizeClaimCode(code)).digest('hex');
}

/** Constant-time comparison of two SHA-256 hex digests. */
export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}
