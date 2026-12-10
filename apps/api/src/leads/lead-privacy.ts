import { createHmac } from 'node:crypto';
import { ipKey } from '../common/client-ip.js';

/**
 * Pseudonymised client address: HMAC-SHA256 keyed with the secret `LEADS_IP_SALT`, over the IPv4
 * address or the IPv6 /64 prefix. It is stored on the lead row and used for the per-address daily
 * cap. It is pseudonymous, not anonymous: whoever holds the secret can test a known address
 * against it, so the secret stays in the server environment and is rotated if it leaks.
 */
export function hashIp(ip: string, secret: string): string {
  return createHmac('sha256', secret).update(ipKey(ip)).digest('hex');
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
