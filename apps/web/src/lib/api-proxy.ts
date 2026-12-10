/**
 * Same-origin proxy to the API. The browser talks to `/api/*` on the web origin, so the Better
 * Auth session cookie is first-party. Pure functions so the header and cookie handling can be
 * unit-tested with a mocked `fetch`.
 */

export const API_DEFAULT_URL = 'http://localhost:4000';

/** Hop-by-hop headers and the ones `fetch` recomputes; never forwarded to the API. */
const SKIP_REQUEST = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'accept-encoding',
  'origin',
]);
const SKIP_RESPONSE = new Set([
  'connection',
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'keep-alive',
  'set-cookie',
]);

/** The public origin Better Auth must see: `WEB_URL`, else what the browser called. */
export function publicOrigin(request: Request, env: NodeJS.ProcessEnv = process.env): string {
  if (env.WEB_URL) return new URL(env.WEB_URL).origin;
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  const proto = request.headers.get('x-forwarded-proto') ?? 'http';
  if (host) return `${proto}://${host}`;
  return new URL(request.url).origin;
}

export function buildUpstreamRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): { url: string; headers: Headers } {
  const base = (env.API_INTERNAL_URL ?? API_DEFAULT_URL).replace(/\/+$/, '');
  const incoming = new URL(request.url);
  const origin = new URL(publicOrigin(request, env));

  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (!SKIP_REQUEST.has(key.toLowerCase())) headers.set(key, value);
  });
  headers.set('origin', origin.origin);
  headers.set('x-forwarded-host', origin.host);
  headers.set('x-forwarded-proto', origin.protocol.replace(':', ''));

  return { url: `${base}${incoming.pathname}${incoming.search}`, headers };
}

export function buildDownstreamResponse(upstream: Response): Response {
  const headers = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!SKIP_RESPONSE.has(key.toLowerCase())) headers.set(key, value);
  });
  // Several Set-Cookie headers must stay separate, so they are appended one by one.
  for (const cookie of upstream.headers.getSetCookie()) headers.append('set-cookie', cookie);
  headers.set('cache-control', 'no-store');
  const noBody = upstream.status === 204 || upstream.status === 304;
  return new Response(noBody ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

export async function forwardToApi(request: Request): Promise<Response> {
  const { url, headers } = buildUpstreamRequest(request);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  try {
    const upstream = await fetch(url, {
      method: request.method,
      headers,
      body: hasBody ? await request.arrayBuffer() : undefined,
      redirect: 'manual',
      cache: 'no-store',
    });
    return buildDownstreamResponse(upstream);
  } catch {
    return Response.json(
      { statusCode: 502, code: 'UPSTREAM_UNAVAILABLE', message: 'API unreachable' },
      { status: 502, headers: { 'cache-control': 'no-store' } },
    );
  }
}
