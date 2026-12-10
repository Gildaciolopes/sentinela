import { z } from 'zod';

const ConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  MQTT_URL: z.url(),
  /** Signs and encrypts Better Auth data; at least 32 characters, never committed. */
  BETTER_AUTH_SECRET: z.string().min(32),
  /** Public origin of the web app (the web proxies /api to this API), e.g. https://app.example. */
  WEB_URL: z.url(),
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535),
  MAIL_FROM: z.string().min(3).default('Sentinela <no-reply@sentinela.local>'),
  /** Sign-in attempts allowed per client per minute (10 in production; the e2e suite needs more). */
  AUTH_SIGNIN_RATE_LIMIT: z.coerce.number().int().min(1).max(10_000).default(10),
  /** Public invitation lookups/accepts per client address per minute. */
  INVITE_PUBLIC_RATE_LIMIT: z.coerce.number().int().min(1).max(10_000).default(10),
  NODE_ENV: z.string().optional(),
  /** Optional SMTP credentials (e.g. a Gmail app password in a pilot). Never logged. */
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  /** Implicit TLS (port 465). Leave unset or false for STARTTLS/plain. */
  SMTP_SECURE: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

export interface Config {
  readonly port: number;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly mqttUrl: string;
  readonly betterAuthSecret: string;
  /** Origin only (no trailing slash). */
  readonly webUrl: string;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly mailFrom: string;
  readonly signInRateLimit: number;
  readonly invitePublicRateLimit: number;
  readonly production: boolean;
  readonly smtpUser?: string;
  readonly smtpPassword?: string;
  readonly smtpSecure: boolean;
}

/**
 * Reads and validates the environment. Throws a readable error that names the offending
 * variables but never echoes their values (they may carry credentials).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const d = parsed.data;
  const production = d.NODE_ENV === 'production';
  if (production) {
    const problems: string[] = [];
    if (/dev-only|insecure/i.test(d.BETTER_AUTH_SECRET)) {
      problems.push('BETTER_AUTH_SECRET: looks like a development placeholder');
    }
    if (!d.WEB_URL.startsWith('https://')) problems.push('WEB_URL: must be https in production');
    if (problems.length > 0) throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  }
  return {
    port: d.PORT,
    databaseUrl: d.DATABASE_URL,
    redisUrl: d.REDIS_URL,
    mqttUrl: d.MQTT_URL,
    betterAuthSecret: d.BETTER_AUTH_SECRET,
    webUrl: new URL(d.WEB_URL).origin,
    smtpHost: d.SMTP_HOST,
    smtpPort: d.SMTP_PORT,
    mailFrom: d.MAIL_FROM,
    signInRateLimit: d.AUTH_SIGNIN_RATE_LIMIT,
    invitePublicRateLimit: d.INVITE_PUBLIC_RATE_LIMIT,
    production,
    ...(d.SMTP_USER ? { smtpUser: d.SMTP_USER } : {}),
    ...(d.SMTP_PASSWORD ? { smtpPassword: d.SMTP_PASSWORD } : {}),
    smtpSecure: d.SMTP_SECURE,
  };
}

export const CONFIG = Symbol('CONFIG');
