/** Better Auth's default session cookie; `__Secure-` is prepended on https. */
export const SESSION_COOKIE = 'better-auth.session_token';

export function hasSessionCookie(request: {
  cookies: { get(name: string): { value: string } | undefined };
}): boolean {
  return [SESSION_COOKIE, `__Secure-${SESSION_COOKIE}`].some(
    (name) => (request.cookies.get(name)?.value ?? '') !== '',
  );
}

/** `/dashboard/...` or `/en/dashboard/...`; returns the locale prefix ('' or '/en'). */
export function dashboardPrefix(pathname: string): string | null {
  const match = /^(\/en)?\/dashboard(\/|$)/.exec(pathname);
  return match ? (match[1] ?? '') : null;
}
