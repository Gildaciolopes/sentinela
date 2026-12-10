import { MeSchema, type Me } from '@sentinela/schemas';
import { cookies, headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { cache } from 'react';

import { redirect } from '@/i18n/navigation';

import { API_DEFAULT_URL, clientIp } from './api-proxy';

/** Structural subset of a zod schema, so this file needs no direct zod import. */
export type Parser<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
};

export type ServerResult<T> =
  { ok: true; data: T } | { ok: false; kind: 'forbidden' | 'inactive' | 'error'; status: number };

export type RawResponse = { status: number; body: unknown };

/**
 * Calls the API from a server component, forwarding the visitor's cookie and address. The API
 * rate-limits public routes per `x-forwarded-for`; without it every visitor's page render would
 * share the web server's own address and one bucket. The value is derived exactly as the proxy
 * does (`clientIp`), never copied from the incoming header.
 */
export async function serverFetchRaw(path: string): Promise<RawResponse> {
  const base = (process.env.API_INTERNAL_URL ?? API_DEFAULT_URL).replace(/\/+$/, '');
  const cookie = (await cookies()).toString();
  const ip = clientIp({ headers: await headers() });
  let response: Response;
  try {
    response = await fetch(`${base}/api${path}`, {
      cache: 'no-store',
      headers: { 'x-forwarded-for': ip, ...(cookie ? { cookie } : {}) },
    });
  } catch {
    return { status: 502, body: null };
  }
  const body: unknown = await response.json().catch(() => null);
  return { status: response.status, body };
}

/**
 * Maps an API answer: 401 redirects to the locale's /login, 404 renders the not-found page, 403
 * comes back as `{ ok: false }` so the caller renders the forbidden panel or the suspended notice.
 */
export function mapResponse<T>(
  { status, body }: RawResponse,
  schema: Parser<T>,
  locale: string,
): ServerResult<T> {
  if (status === 401) redirect({ href: '/login', locale });
  if (status === 404) notFound();
  if (status === 403) {
    const code = (body as { code?: string } | null)?.code;
    return { ok: false, kind: code === 'TENANT_INACTIVE' ? 'inactive' : 'forbidden', status };
  }
  if (status >= 200 && status < 300) {
    const parsed = schema.safeParse(body);
    if (parsed.success) return { ok: true, data: parsed.data };
  }
  return { ok: false, kind: 'error', status };
}

/** GET + validate from a server component. */
export async function serverGet<T>(
  path: string,
  schema: Parser<T>,
  locale: string,
): Promise<ServerResult<T>> {
  return mapResponse(await serverFetchRaw(path), schema, locale);
}

/** The signed-in user, memoised per request. Redirects to /login on 401. */
export const getMe = cache(async (locale: string): Promise<Me | null> => {
  const result = await serverGet('/me', MeSchema, locale);
  return result.ok ? result.data : null;
});

/** Same as getMe but never redirects: for the login page. */
export async function peekMe(): Promise<Me | null> {
  const { status, body } = await serverFetchRaw('/me');
  if (status !== 200) return null;
  const parsed = MeSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}
