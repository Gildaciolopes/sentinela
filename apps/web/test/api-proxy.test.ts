import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET, POST } from '../src/app/api/[...path]/route';
import { clientIp, MAX_BODY_BYTES } from '../src/lib/api-proxy';

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function mockFetch(impl: FetchFn) {
  const fn = vi.fn<FetchFn>(impl);
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('/api/* proxy', () => {
  it('forwards method, path, query, cookie, content-type and body; sets the public origin', async () => {
    vi.stubEnv('API_INTERNAL_URL', 'http://api.test:4000/');
    vi.stubEnv('WEB_URL', 'https://sentinela.example');
    const fn = mockFetch(async () => Response.json({ ok: true }, { status: 201 }));

    const res = await POST(
      new Request('http://localhost:3000/api/sites?x=1&y=a%20b', {
        method: 'POST',
        headers: {
          cookie: 'better-auth.session_token=abc; other=1',
          'content-type': 'application/json',
          origin: 'https://sentinela.example',
          host: 'localhost:3000',
        },
        body: JSON.stringify({ name: 'Loja' }),
      }),
    );

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true });
    const [url, init] = fn.mock.calls[0]!;
    expect(url).toBe('http://api.test:4000/api/sites?x=1&y=a%20b');
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('cookie')).toBe('better-auth.session_token=abc; other=1');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('origin')).toBe('https://sentinela.example');
    expect(headers.get('x-forwarded-host')).toBe('sentinela.example');
    expect(headers.get('x-forwarded-proto')).toBe('https');
    expect(headers.has('host')).toBe(false);
    expect(new TextDecoder().decode(init?.body as ArrayBuffer)).toBe('{"name":"Loja"}');
  });

  it('sends no body on GET and falls back to the request host when WEB_URL is unset', async () => {
    vi.stubEnv('WEB_URL', '');
    vi.stubEnv('API_INTERNAL_URL', '');
    delete process.env.WEB_URL;
    delete process.env.API_INTERNAL_URL;
    const fn = mockFetch(async () => Response.json({ sites: [] }));
    await GET(
      new Request('http://localhost:3000/api/sites', { headers: { host: 'web.test:3000' } }),
    );
    const [url, init] = fn.mock.calls[0]!;
    expect(url).toBe('http://localhost:4000/api/sites');
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).has('origin')).toBe(false); // never synthesised
  });

  it('returns status, body and every set-cookie header unchanged', async () => {
    const upstreamHeaders = new Headers({ 'content-type': 'application/json' });
    upstreamHeaders.append(
      'set-cookie',
      'better-auth.session_token=s1; Path=/; HttpOnly; SameSite=Lax',
    );
    upstreamHeaders.append('set-cookie', 'better-auth.session_data=d1; Path=/; Max-Age=300');
    mockFetch(
      async () =>
        new Response(JSON.stringify({ code: 'X' }), { status: 401, headers: upstreamHeaders }),
    );
    const res = await POST(
      new Request('http://localhost:3000/api/auth/sign-in/email', {
        method: 'POST',
        body: '{}',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
      }),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: 'X' });
    expect(res.headers.getSetCookie()).toEqual([
      'better-auth.session_token=s1; Path=/; HttpOnly; SameSite=Lax',
      'better-auth.session_data=d1; Path=/; Max-Age=300',
    ]);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('passes 204 through without a body', async () => {
    mockFetch(async () => new Response(null, { status: 204 }));
    const res = await GET(
      new Request('http://localhost:3000/api/sites/1', {
        method: 'DELETE',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
      }),
    );
    expect(res.status).toBe(204);
  });

  it('answers 502 when the API is unreachable', async () => {
    mockFetch(async () => {
      throw new TypeError('fetch failed');
    });
    const res = await GET(new Request('http://localhost:3000/api/me'));
    expect(res.status).toBe(502);
  });

  describe('client address headers', () => {
    it('drops every client-supplied address header and sets x-forwarded-for to the last hop', async () => {
      vi.stubEnv('WEB_URL', 'http://localhost:3000');
      const fn = mockFetch(async () => Response.json({}));
      await GET(
        new Request('http://localhost:3000/api/me', {
          headers: {
            'x-forwarded-for': '6.6.6.6, 1.2.3.4, 203.0.113.9',
            'x-real-ip': '6.6.6.6',
            forwarded: 'for=6.6.6.6',
            'x-client-ip': '6.6.6.6',
            'cf-connecting-ip': '6.6.6.6',
            'true-client-ip': '6.6.6.6',
          },
        }),
      );
      const headers = new Headers(fn.mock.calls[0]![1]?.headers);
      expect(headers.get('x-forwarded-for')).toBe('203.0.113.9');
      for (const h of [
        'x-real-ip',
        'forwarded',
        'x-client-ip',
        'cf-connecting-ip',
        'true-client-ip',
      ]) {
        expect(headers.has(h)).toBe(false);
      }
    });

    it('falls back to one shared bucket when the address is missing or not an IP', () => {
      expect(clientIp(new Request('http://x/api/me'))).toBe('0.0.0.0');
      expect(
        clientIp(new Request('http://x/api/me', { headers: { 'x-forwarded-for': 'garbage' } })),
      ).toBe('0.0.0.0');
      expect(
        clientIp(new Request('http://x/api/me', { headers: { 'x-forwarded-for': '2001:db8::1' } })),
      ).toBe('2001:db8::1');
    });
  });

  describe('origin check', () => {
    const post = (headers: Record<string, string>) =>
      new Request('http://localhost:3000/api/auth/sign-in/email', {
        method: 'POST',
        body: '{}',
        headers: { host: 'localhost:3000', ...headers },
      });

    it.each([
      ['a foreign origin', { origin: 'https://evil.example' }],
      ['no origin', {}],
    ])('rejects a POST with %s and never calls the API', async (_name, headers) => {
      vi.stubEnv('WEB_URL', 'http://localhost:3000');
      const fn = mockFetch(async () => Response.json({}));
      const res = await POST(post(headers));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Bad origin',
      });
      expect(fn).not.toHaveBeenCalled();
    });

    it('uses the request own origin when WEB_URL is unset', async () => {
      delete process.env.WEB_URL;
      const fn = mockFetch(async () => Response.json({}));
      expect((await POST(post({ origin: 'http://localhost:3000' }))).status).toBe(200);
      expect(fn).toHaveBeenCalledOnce();
      expect((await POST(post({ origin: 'http://evil.example' }))).status).toBe(403);
    });

    it('lets provider webhooks through without an Origin header, forwarding their token', async () => {
      vi.stubEnv('WEB_URL', 'http://localhost:3000');
      const fn = mockFetch(async () => Response.json({ received: true }));
      const res = await POST(
        new Request('http://localhost:3000/api/webhooks/asaas', {
          method: 'POST',
          body: '{}',
          headers: { host: 'localhost:3000', 'asaas-access-token': 'shared-token-value' },
        }),
      );
      expect(res.status).toBe(200);
      expect(new Headers(fn.mock.calls[0]![1]?.headers).get('asaas-access-token')).toBe(
        'shared-token-value',
      );
    });

    it('forwards the browser origin unchanged', async () => {
      vi.stubEnv('WEB_URL', 'http://localhost:3000');
      const fn = mockFetch(async () => Response.json({}));
      await POST(post({ origin: 'http://localhost:3000' }));
      expect(new Headers(fn.mock.calls[0]![1]?.headers).get('origin')).toBe(
        'http://localhost:3000',
      );
    });
  });

  describe('body cap', () => {
    it('answers 413 above 1 MiB, by content-length or by streamed size', async () => {
      vi.stubEnv('WEB_URL', 'http://localhost:3000');
      const fn = mockFetch(async () => Response.json({}));
      const base = { origin: 'http://localhost:3000', host: 'localhost:3000' };
      const declared = await POST(
        new Request('http://localhost:3000/api/sites', {
          method: 'POST',
          body: '{}',
          headers: { ...base, 'content-length': String(MAX_BODY_BYTES + 1) },
        }),
      );
      expect(declared.status).toBe(413);
      const streamed = await POST(
        new Request('http://localhost:3000/api/sites', {
          method: 'POST',
          body: new Uint8Array(MAX_BODY_BYTES + 1),
          headers: base,
        }),
      );
      expect(streamed.status).toBe(413);
      expect(fn).not.toHaveBeenCalled();
    });
  });
});

describe('/api/* proxy: Server-Sent Events', () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  it('passes the upstream stream through incrementally and forwards the abort', async () => {
    let push!: (text: string) => void;
    let upstreamSignal: AbortSignal | undefined;
    mockFetch(async (_url, init) => {
      upstreamSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          push = (text) => controller.enqueue(enc.encode(text));
          init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    const abort = new AbortController();
    const res = await GET(
      new Request('http://localhost:3000/api/alarms/stream', { signal: abort.signal }),
    );
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-store, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const reader = res.body!.getReader();
    push(': hb\n\n');
    expect(dec.decode((await reader.read()).value)).toBe(': hb\n\n');
    push('event: alarm\ndata: {}\n\n'); // arrives while the stream is still open
    expect(dec.decode((await reader.read()).value)).toContain('event: alarm');

    expect(upstreamSignal?.aborted).toBe(false);
    abort.abort();
    expect(upstreamSignal?.aborted).toBe(true);
    await expect(reader.read()).rejects.toThrow();
  });
});
