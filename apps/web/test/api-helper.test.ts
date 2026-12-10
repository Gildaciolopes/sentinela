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
vi.mock('next/headers', () => ({ cookies: async () => ({ toString: () => 'a=b' }) }));
vi.mock('next/navigation', () => ({ notFound: () => notFound() }));
vi.mock('@/i18n/navigation', () => ({ redirect: (arg: unknown) => redirect(arg) }));

const { mapResponse, serverGet } = await import('../src/lib/api');

beforeEach(() => {
  redirect.mockClear();
  notFound.mockClear();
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
    expect(calls[0]![1].headers).toEqual({ cookie: 'a=b' });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
});
