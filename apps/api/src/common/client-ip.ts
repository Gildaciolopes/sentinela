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
