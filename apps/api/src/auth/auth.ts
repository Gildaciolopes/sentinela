import { APIError, betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { PASSWORD_MIN_LENGTH } from '@sentinela/schemas';
import type { PrismaClient } from '../db/clients.js';

export interface AuthConfig {
  readonly webUrl: string;
  readonly betterAuthSecret: string;
  /** Sign-in attempts per client per minute. */
  readonly signInRateLimit?: number;
  /** NODE_ENV=production: cookies are always Secure. */
  readonly production?: boolean;
}

/**
 * Better Auth, running inside the API. The web app proxies `/api/*` to this process, so the session
 * cookie is first-party to the web origin (`WEB_URL`). Public sign-up is off: accounts are created
 * by invitation (see InvitationAcceptService) or the seed.
 *
 * `db` must be the unwrapped system client: Better Auth reads and writes `user` before any
 * tenant is known (sign-in), and its tables are not tenant-scoped.
 */
export function createAuth(db: PrismaClient, config: AuthConfig) {
  const secure = config.webUrl.startsWith('https://') || config.production === true;
  return betterAuth({
    appName: 'Sentinela',
    baseURL: config.webUrl,
    secret: config.betterAuthSecret,
    trustedOrigins: [config.webUrl],
    database: prismaAdapter(db, { provider: 'postgresql' }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: 128,
    },
    user: {
      additionalFields: {
        tenantId: { type: 'string', required: false, input: false },
        role: { type: 'string', required: false, input: false },
        active: { type: 'boolean', required: false, defaultValue: true, input: false },
      },
    },
    session: { expiresIn: 60 * 60 * 24 * 7 },
    advanced: {
      useSecureCookies: secure,
      // Only the web proxy reaches this API and it overwrites x-forwarded-for with a single
      // client address, so each client gets its own rate-limit bucket.
      ipAddress: { ipAddressHeaders: ['x-forwarded-for'] },
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax', secure },
    },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      customRules: { '/sign-in/email': { window: 60, max: config.signInRateLimit ?? 10 } },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            // Deactivated users cannot start a session (their old ones are deleted on deactivation).
            const user = await db.user.findUnique({
              where: { id: session.userId },
              select: { active: true },
            });
            if (!user?.active) {
              throw new APIError('FORBIDDEN', { message: 'Account deactivated' });
            }
            return { data: session };
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
export const AUTH = Symbol('AUTH');
