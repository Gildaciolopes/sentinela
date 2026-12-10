import type { ExecutionContext } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { isAllowedOrigin, OriginGuard } from '../src/auth/origin.guard.js';
import { ApiError } from '../src/common/api-error.js';
import { clientIp } from '../src/common/client-ip.js';
import { Throttle } from '../src/common/throttle.js';
import type { Config } from '../src/config.js';

const WEB = 'https://app.example';

function ctx(method: string, origin?: string): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ method, headers: { origin } }) }),
  } as unknown as ExecutionContext;
}

describe('OriginGuard', () => {
  const guard = new OriginGuard({ webUrl: WEB } as Config);

  it('lets safe methods through without an origin', () => {
    expect(isAllowedOrigin('GET', undefined, WEB)).toBe(true);
    expect(isAllowedOrigin('HEAD', 'https://evil.example', WEB)).toBe(true);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s needs the web origin', (method) => {
    expect(guard.canActivate(ctx(method, WEB))).toBe(true);
    for (const origin of [undefined, 'https://evil.example', `${WEB}.evil.example`, 'null']) {
      expect(() => guard.canActivate(ctx(method, origin))).toThrow(ApiError);
    }
  });

  it('answers 403 FORBIDDEN', () => {
    try {
      guard.canActivate(ctx('POST', 'https://evil.example'));
      expect.unreachable();
    } catch (error) {
      expect((error as ApiError).getStatus()).toBe(403);
      expect((error as ApiError).code).toBe('FORBIDDEN');
    }
  });
});

describe('Throttle', () => {
  it('allows max hits per window, then RATE_LIMITED, then resets', () => {
    const t = new Throttle();
    for (let i = 0; i < 3; i++) t.hit('k', 3, 1000, 0);
    try {
      t.hit('k', 3, 1000, 10);
      expect.unreachable();
    } catch (error) {
      expect((error as ApiError).getStatus()).toBe(429);
      expect((error as ApiError).code).toBe('RATE_LIMITED');
    }
    expect(() => t.hit('other', 3, 1000, 10)).not.toThrow();
    expect(() => t.hit('k', 3, 1000, 1000)).not.toThrow();
  });
});

describe('clientIp', () => {
  it('uses the last forwarded entry and falls back to unknown', () => {
    expect(clientIp({ headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2' } })).toBe('2.2.2.2');
    expect(clientIp({ headers: {} })).toBe('unknown');
  });
});
