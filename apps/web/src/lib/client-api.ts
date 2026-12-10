/** Browser helper for mutations, through the same-origin proxy. Never throws. */

export type ClientResult<T = unknown> =
  { ok: true; status: number; data: T } | { ok: false; status: number; code: string };

export async function clientFetch<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<ClientResult<T>> {
  try {
    const response = await fetch(`/api${path}`, {
      method: init.method ?? 'GET',
      headers: init.body !== undefined ? { 'content-type': 'application/json' } : {},
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (response.ok) return { ok: true, status: response.status, data: json as T };
    const code = (json as { code?: string } | null)?.code;
    return { ok: false, status: response.status, code: code ?? 'UNKNOWN' };
  } catch {
    return { ok: false, status: 0, code: 'NETWORK' };
  }
}

/** Better Auth answers `{ code, message }` with its own codes; map to a generic error code. */
export function errorKey(code: string): string {
  const known = [
    'UNAUTHENTICATED',
    'FORBIDDEN',
    'TENANT_INACTIVE',
    'NOT_FOUND',
    'CONFLICT',
    'VALIDATION',
    'NETWORK',
  ];
  return known.includes(code) ? code : 'UNKNOWN';
}
