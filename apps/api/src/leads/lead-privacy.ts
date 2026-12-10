import { createHash } from 'node:crypto';

/** Salted SHA-256 of the client address: enough to spot repeats, useless to recover the address. */
export function hashIp(ip: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${ip}`).digest('hex');
}

/** Browser name only (no version, no OS): coarse on purpose. */
export function userAgentFamily(ua: string | undefined): string {
  if (!ua) return 'unknown';
  if (/Edg(e|A|iOS)?\//.test(ua)) return 'edge';
  if (/OPR\/|Opera/.test(ua)) return 'opera';
  if (/Firefox\/|FxiOS\//.test(ua)) return 'firefox';
  if (/Chrome\/|Chromium\/|CriOS\//.test(ua)) return 'chrome';
  if (/Safari\//.test(ua)) return 'safari';
  return 'other';
}
