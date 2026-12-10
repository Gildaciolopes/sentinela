import { SiteListSchema } from '@sentinela/schemas';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const redirect = vi.fn((arg: unknown) => {
  throw new Error(`REDIRECT ${JSON.stringify(arg)}`);
});
const notFound = vi.fn(() => {
  throw new Error('NOT_FOUND');
});

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  cache: <T>(fn: T) => fn,
}));
let incoming: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ toString: () => 'a=b' }),
  headers: async () => new Headers(incoming),
}));
vi.mock('next/navigation', () => ({ notFound: () => notFound() }));
vi.mock('@/i18n/navigation', () => ({ redirect: (arg: unknown) => redirect(arg) }));

const { mapResponse, serverFetchRaw, serverGet } = await import('../src/lib/api');

beforeEach(() => {
  redirect.mockClear();
  notFound.mockClear();
});

describe('serverFetchRaw', () => {
  const fetchMock = vi.fn((..._args: unknown[]) =>
    Promise.resolve(new Response('{}', { status: 200 })),
  );
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  const sent = () => (fetchMock.mock.calls[0]?.[1] as { headers: Record<string, string> }).headers;

  it("forwards the visitor's address derived like the proxy (last entry) plus the cookie", async () => {
    incoming = { 'x-forwarded-for': '9.9.9.9, 203.0.113.7' };
    await serverFetchRaw('/ack/abc');
    expect(sent()['x-forwarded-for']).toBe('203.0.113.7');
    expect(sent().cookie).toBe('a=b');
  });

  it('never copies a garbage client value: it falls back to the shared bucket', async () => {
    incoming = { 'x-forwarded-for': 'not-an-ip' };
    await serverFetchRaw('/ack/abc');
    expect(sent()['x-forwarded-for']).toBe('0.0.0.0');
  });

  it('two visitors are forwarded with their own addresses', async () => {
    incoming = { 'x-forwarded-for': '198.51.100.1' };
    await serverFetchRaw('/ack/abc');
    incoming = { 'x-forwarded-for': '198.51.100.2' };
    await serverFetchRaw('/ack/abc');
    const ips = fetchMock.mock.calls.map(
      (c) => (c[1] as { headers: Record<string, string> }).headers['x-forwarded-for'],
    );
    expect(ips).toEqual(['198.51.100.1', '198.51.100.2']);
  });
});

describe('mapResponse', () => {
  const body = {
    sites: [
      {
        id: 's1',
        name: 'Loja',
        timezone: 'America/Sao_Paulo',
        createdAt: '2026-12-10T12:00:00.000Z',
      },
    ],
  };

  it('parses 2xx with the schema', () => {
    expect(mapResponse({ status: 200, body }, SiteListSchema, 'pt-BR')).toEqual({
      ok: true,
      data: body,
    });
  });

  it('401 redirects to the locale login', () => {
    expect(() => mapResponse({ status: 401, body: null }, SiteListSchema, 'en')).toThrow(
      /REDIRECT/,
    );
    expect(redirect).toHaveBeenCalledWith({ href: '/login', locale: 'en' });
  });

  it('404 calls notFound()', () => {
    expect(() => mapResponse({ status: 404, body: null }, SiteListSchema, 'pt-BR')).toThrow(
      'NOT_FOUND',
    );
  });

  it('403 FORBIDDEN and 403 TENANT_INACTIVE are told apart', () => {
    expect(
      mapResponse({ status: 403, body: { code: 'FORBIDDEN' } }, SiteListSchema, 'pt-BR'),
    ).toMatchObject({
      ok: false,
      kind: 'forbidden',
    });
    expect(
      mapResponse({ status: 403, body: { code: 'TENANT_INACTIVE' } }, SiteListSchema, 'pt-BR'),
    ).toMatchObject({ ok: false, kind: 'inactive' });
  });

  it('an invalid 2xx body or a 5xx is an error result', () => {
    expect(mapResponse({ status: 200, body: { nope: 1 } }, SiteListSchema, 'pt-BR')).toMatchObject({
      ok: false,
      kind: 'error',
    });
    expect(mapResponse({ status: 500, body: null }, SiteListSchema, 'pt-BR')).toMatchObject({
      ok: false,
      kind: 'error',
    });
  });
});

describe('serverGet', () => {
  it('forwards the cookie to API_INTERNAL_URL/api/<path>', async () => {
    vi.stubEnv('API_INTERNAL_URL', 'http://api.test:4000');
    const fn = vi.fn(async () => Response.json({ sites: [] }));
    vi.stubGlobal('fetch', fn);
    const result = await serverGet('/sites', SiteListSchema, 'pt-BR');
    expect(result).toEqual({ ok: true, data: { sites: [] } });
    const calls = fn.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0]![0]).toBe('http://api.test:4000/api/sites');
    expect(calls[0]![1].headers).toMatchObject({ cookie: 'a=b' });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
});
