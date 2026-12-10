import createMiddleware from 'next-intl/middleware';
import { NextResponse, type NextRequest } from 'next/server';

import { routing } from './i18n/routing';
import { dashboardPrefix, hasSessionCookie } from './lib/session';

const intl = createMiddleware(routing);

// Next 16 renamed `middleware.ts` to `proxy.ts`.
export default function proxy(request: NextRequest) {
  // Early redirect only; the real session check stays server-side in the dashboard layout.
  const prefix = dashboardPrefix(request.nextUrl.pathname);
  if (prefix !== null && !hasSessionCookie(request)) {
    return NextResponse.redirect(new URL(`${prefix}/login`, request.url));
  }
  return intl(request);
}

export const config = {
  // Everything except API routes, Next internals and files with an extension.
  matcher: ['/((?!api|_next|_vercel|.*\\..*).*)'],
};
