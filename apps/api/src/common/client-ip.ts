import type { Request } from 'express';

/**
 * The client address as the web proxy reports it. The API port is not public: only the web app
 * reaches it, and it overwrites `x-forwarded-for` with a single address (docs/architecture.md).
 * The last entry is used in case an extra proxy ever appends one.
 */
export function clientIp(req: Pick<Request, 'headers'>): string {
  const raw = req.headers['x-forwarded-for'];
  const value = Array.isArray(raw) ? raw.join(',') : (raw ?? '');
  return value.split(',').at(-1)?.trim() || 'unknown';
}

/**
 * The address to rate-limit and pseudonymise by. IPv4 stays as is; IPv6 collapses to its /64
 * prefix, because one subscriber usually owns a whole /64 and could otherwise rotate through
 * billions of addresses to dodge a per-address limit. IPv4-mapped IPv6 is read as IPv4.
 */
export function ipKey(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  if (!ip.includes(':')) return ip;
  const zone = ip.indexOf('%');
  const bare = zone === -1 ? ip : ip.slice(0, zone);
  const [headRaw = '', tailRaw] = bare.split('::');
  const head = headRaw === '' ? [] : headRaw.split(':');
  const tail = tailRaw === undefined || tailRaw === '' ? [] : tailRaw.split(':');
  const missing = tailRaw === undefined ? 0 : Math.max(0, 8 - head.length - tail.length);
  const groups = [...head, ...Array<string>(missing).fill('0'), ...tail]
    .slice(0, 4)
    .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ''));
  while (groups.length < 4) groups.push('0');
  return `${groups.join(':')}::/64`;
}
