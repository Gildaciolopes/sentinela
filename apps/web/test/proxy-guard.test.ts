import { describe, expect, it } from 'vitest';

import { dashboardPrefix, hasSessionCookie } from '../src/lib/session';

function req(cookie: Record<string, string>) {
  return {
    cookies: {
      get: (name: string) => (name in cookie ? { name, value: cookie[name]! } : undefined),
    },
  } as Parameters<typeof hasSessionCookie>[0];
}

describe('proxy guard helpers', () => {
  it('detects the Better Auth session cookie, with and without the https prefix', () => {
    expect(hasSessionCookie(req({ 'better-auth.session_token': 'x' }))).toBe(true);
    expect(hasSessionCookie(req({ '__Secure-better-auth.session_token': 'x' }))).toBe(true);
    expect(hasSessionCookie(req({ 'better-auth.session_token': '' }))).toBe(false);
    expect(hasSessionCookie(req({ other: 'x' }))).toBe(false);
  });

  it('finds dashboard paths per locale', () => {
    expect(dashboardPrefix('/dashboard')).toBe('');
    expect(dashboardPrefix('/dashboard/sites/1')).toBe('');
    expect(dashboardPrefix('/en/dashboard')).toBe('/en');
    expect(dashboardPrefix('/login')).toBeNull();
    expect(dashboardPrefix('/dashboards')).toBeNull();
    expect(dashboardPrefix('/en')).toBeNull();
  });
});
