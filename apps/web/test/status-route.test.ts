import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from '../src/app/api/status/route';

const system = {
  status: 'ok',
  version: '0.1.0',
  timestamp: '2026-12-10T12:00:00.000Z',
  services: [
    { name: 'postgres', state: 'up', latencyMs: 3 },
    { name: 'redis', state: 'up', latencyMs: 1 },
    { name: 'mqtt', state: 'up', latencyMs: 8 },
  ],
};

function mockFetch(impl: () => Promise<Response>) {
  const fn = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(impl);
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('GET /api/status', () => {
  it('returns reachable: true with the validated body, and calls API_INTERNAL_URL/health', async () => {
    vi.stubEnv('API_INTERNAL_URL', 'http://api.test:4000');
    const fn = mockFetch(async () => Response.json(system));
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reachable: true, system });
    expect(fn.mock.calls[0]?.[0]).toBe('http://api.test:4000/health');
  });

  it('accepts the 503 degraded body', async () => {
    const degraded = {
      ...system,
      status: 'degraded',
      services: [
        { name: 'postgres', state: 'down', latencyMs: null, error: 'timeout' },
        system.services[1],
        system.services[2],
      ],
    };
    mockFetch(async () => Response.json(degraded, { status: 503 }));
    const body = await (await GET()).json();
    expect(body).toEqual({ reachable: true, system: degraded });
  });

  it('returns reachable: false for an invalid body', async () => {
    mockFetch(async () => Response.json({ hello: 'world' }));
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reachable: false });
  });

  it('returns reachable: false for a non-JSON body', async () => {
    mockFetch(async () => new Response('<html>bad gateway</html>', { status: 502 }));
    expect(await (await GET()).json()).toEqual({ reachable: false });
  });

  it('returns reachable: false when fetch throws', async () => {
    mockFetch(async () => {
      throw new TypeError('fetch failed');
    });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reachable: false });
  });
});
