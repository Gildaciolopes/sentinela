import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET, POST } from '../src/app/api/[...path]/route';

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
          origin: 'http://localhost:3000',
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
    expect(new Headers(init?.headers).get('origin')).toBe('http://web.test:3000');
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
      new Request('http://localhost:3000/api/auth/sign-in/email', { method: 'POST', body: '{}' }),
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
    const res = await GET(new Request('http://localhost:3000/api/sites/1', { method: 'DELETE' }));
    expect(res.status).toBe(204);
  });

  it('answers 502 when the API is unreachable', async () => {
    mockFetch(async () => {
      throw new TypeError('fetch failed');
    });
    const res = await GET(new Request('http://localhost:3000/api/me'));
    expect(res.status).toBe(502);
  });
});
