/**
 * Same-origin proxy to the API. The browser talks to `/api/*` on the web origin, so the Better
 * Auth session cookie is first-party. Pure functions so the header and cookie handling can be
 * unit-tested with a mocked `fetch`.
 */

import { isIP } from 'node:net';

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
  // Client-controlled address headers are never forwarded: the API rate-limits on
  // `x-forwarded-for`, which this proxy alone sets (see `clientIp`).
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'x-client-ip',
  'cf-connecting-ip',
  'true-client-ip',
]);

/** Largest request body the proxy accepts (the API's own JSON limit is 100 kB). */
export const MAX_BODY_BYTES = 1024 * 1024;
const FALLBACK_IP = '0.0.0.0';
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

/**
 * The client address the API may rate-limit on.
 *
 * Next sets `x-forwarded-for` from the socket only when the request does not already carry one
 * (`req.headers['x-forwarded-for'] ??= socket.remoteAddress`), so a directly exposed server would
 * hand us the client's own value, and a reverse proxy in front appends the peer it saw. In both
 * cases the LAST entry is the only one not chosen by the client when a trusted reverse proxy is
 * present; production must run behind one (docs/architecture.md). Earlier entries are ignored.
 * An unparsable or missing value falls back to one shared bucket, which fails closed.
 */
export function clientIp(request: { headers: { get(name: string): string | null } }): string {
  const raw = request.headers.get('x-forwarded-for');
  if (!raw) return FALLBACK_IP;
  const last = raw.split(',').at(-1)?.trim() ?? '';
  return isIP(last) ? last : FALLBACK_IP;
}

/** Method that can change state: needs a matching Origin. */
const isUnsafe = (method: string) => method !== 'GET' && method !== 'HEAD';

/**
 * True when a state-changing request comes from the web app itself. A missing Origin is rejected
 * too (browsers always send one on cross-site POST/PUT/PATCH/DELETE), which stops login CSRF.
 */
export function isOriginAllowed(request: Request, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isUnsafe(request.method)) return true;
  const origin = request.headers.get('origin');
  return origin !== null && origin === publicOrigin(request, env);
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
  // `Origin` is forwarded unchanged (copied above); the API checks it against WEB_URL itself.
  headers.set('x-forwarded-for', clientIp(request));
  headers.set('x-forwarded-host', origin.host);
  headers.set('x-forwarded-proto', origin.protocol.replace(':', ''));

  return { url: `${base}${incoming.pathname}${incoming.search}`, headers };
}

const isEventStream = (response: Response): boolean =>
  (response.headers.get('content-type') ?? '').toLowerCase().startsWith('text/event-stream');

/**
 * The upstream body is handed over as a ReadableStream, never read into memory, so SSE chunks
 * reach the browser as they arrive.
 */
export function buildDownstreamResponse(upstream: Response): Response {
  const headers = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!SKIP_RESPONSE.has(key.toLowerCase())) headers.set(key, value);
  });
  // Several Set-Cookie headers must stay separate, so they are appended one by one.
  for (const cookie of upstream.headers.getSetCookie()) headers.append('set-cookie', cookie);
  headers.set('cache-control', 'no-store');
  if (isEventStream(upstream)) {
    // Server-Sent Events: never transform or buffer in an intermediary (nginx honours this one).
    headers.set('cache-control', 'no-store, no-transform');
    headers.set('x-accel-buffering', 'no');
  }
  const noBody = upstream.status === 204 || upstream.status === 304;
  return new Response(noBody ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

const errorResponse = (status: number, code: string, message: string): Response =>
  Response.json(
    { statusCode: status, code, message },
    { status, headers: { 'cache-control': 'no-store' } },
  );

/** Reads the body, giving up as soon as it exceeds `limit` bytes. Returns null when too large. */
async function readCapped(request: Request, limit: number): Promise<ArrayBuffer | null> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > limit) return null;
  if (!request.body) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const buffer = new ArrayBuffer(size);
  const out = new Uint8Array(buffer);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return buffer;
}

export async function forwardToApi(request: Request): Promise<Response> {
  // Provider webhooks come from servers, not browsers: no Origin header. The API authenticates
  // them with their own shared token, so only these paths skip the browser origin check.
  const isWebhook = new URL(request.url).pathname.startsWith('/api/webhooks/');
  if (!isWebhook && !isOriginAllowed(request)) {
    return errorResponse(403, 'FORBIDDEN', 'Bad origin');
  }
  const { url, headers } = buildUpstreamRequest(request);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  let body: ArrayBuffer | undefined;
  if (hasBody) {
    const read = await readCapped(request, MAX_BODY_BYTES);
    if (!read) return errorResponse(413, 'VALIDATION', 'Request body too large');
    body = read;
  }
  try {
    const upstream = await fetch(url, {
      method: request.method,
      headers,
      body,
      redirect: 'manual',
      cache: 'no-store',
      // A closed tab aborts the request; forwarding it frees the API connection (SSE streams).
      signal: request.signal,
    });
    return buildDownstreamResponse(upstream);
  } catch {
    return Response.json(
      { statusCode: 502, code: 'UPSTREAM_UNAVAILABLE', message: 'API unreachable' },
      { status: 502, headers: { 'cache-control': 'no-store' } },
    );
  }
}
