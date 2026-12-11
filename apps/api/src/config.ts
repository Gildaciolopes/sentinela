import { z } from 'zod';
import { AI_ROUTING_ENV_SHAPE, routingFromParsed, type ModelRouting } from './ai/routing.js';
import { loadBillingConfig, type BillingConfig } from './billing/billing-config.js';

const ConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  MQTT_URL: z.url(),
  /** Broker admin account: the API manages device credentials through dynamic security. */
  MQTT_ADMIN_USERNAME: z.string().min(1),
  MQTT_ADMIN_PASSWORD: z.string().min(1),
  /** Account of the API health check client (publishes to sentinela/health/#). */
  MQTT_HEALTH_USERNAME: z.string().min(1),
  MQTT_HEALTH_PASSWORD: z.string().min(1),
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
  /** Where new waitlist/contact submissions are announced. */
  LEADS_NOTIFY_EMAIL: z.email().default('leads@sentinela.local'),
  /** Salt of the lead IP hash. Required in production; a fixed dev default elsewhere. */
  LEADS_IP_SALT: z.string().min(16).optional(),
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

/** What the database clients need; both the API and the worker config satisfy it. */
export interface DbConfig {
  readonly databaseUrl: string;
}

/** What the SMTP sender needs; both the API and the worker config satisfy it. */
export interface MailConfig {
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly mailFrom: string;
  readonly smtpUser?: string;
  readonly smtpPassword?: string;
  readonly smtpSecure: boolean;
}

export interface Config extends DbConfig, MailConfig {
  readonly port: number;
  readonly redisUrl: string;
  readonly mqttUrl: string;
  readonly mqttAdminUsername: string;
  readonly mqttAdminPassword: string;
  readonly mqttHealthUsername: string;
  readonly mqttHealthPassword: string;
  readonly betterAuthSecret: string;
  /** Origin only (no trailing slash). */
  readonly webUrl: string;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly mailFrom: string;
  readonly signInRateLimit: number;
  readonly invitePublicRateLimit: number;
  readonly leadsNotifyEmail: string;
  readonly leadsIpSalt: string;
  readonly production: boolean;
  readonly smtpUser?: string;
  readonly smtpPassword?: string;
  readonly smtpSecure: boolean;
  /** Payment provider (F10): the fake in development and CI, Asaas sandbox in a pilot. */
  readonly billing: BillingConfig;
}

/**
 * Reads and validates the environment of the HTTP API. Throws a readable error that names the offending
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
    if (!d.LEADS_IP_SALT) problems.push('LEADS_IP_SALT: required in production');
    else if (/dev-only|insecure/i.test(d.LEADS_IP_SALT)) {
      problems.push('LEADS_IP_SALT: looks like a development placeholder');
    }
    if (!d.WEB_URL.startsWith('https://')) problems.push('WEB_URL: must be https in production');
    if (problems.length > 0) throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  }
  return {
    port: d.PORT,
    databaseUrl: d.DATABASE_URL,
    redisUrl: d.REDIS_URL,
    mqttUrl: d.MQTT_URL,
    mqttAdminUsername: d.MQTT_ADMIN_USERNAME,
    mqttAdminPassword: d.MQTT_ADMIN_PASSWORD,
    mqttHealthUsername: d.MQTT_HEALTH_USERNAME,
    mqttHealthPassword: d.MQTT_HEALTH_PASSWORD,
    betterAuthSecret: d.BETTER_AUTH_SECRET,
    webUrl: new URL(d.WEB_URL).origin,
    smtpHost: d.SMTP_HOST,
    smtpPort: d.SMTP_PORT,
    mailFrom: d.MAIL_FROM,
    signInRateLimit: d.AUTH_SIGNIN_RATE_LIMIT,
    invitePublicRateLimit: d.INVITE_PUBLIC_RATE_LIMIT,
    leadsNotifyEmail: d.LEADS_NOTIFY_EMAIL,
    leadsIpSalt: d.LEADS_IP_SALT ?? 'dev-only-insecure-leads-salt',
    production,
    ...(d.SMTP_USER ? { smtpUser: d.SMTP_USER } : {}),
    ...(d.SMTP_PASSWORD ? { smtpPassword: d.SMTP_PASSWORD } : {}),
    smtpSecure: d.SMTP_SECURE,
    billing: loadBillingConfig(env),
  };
}

function describeIssues(error: z.ZodError): string {
  const problems = error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
  return `Invalid configuration: ${problems}`;
}

const WorkerConfigSchema = z.object({
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  MQTT_URL: z.url(),
  MQTT_INGEST_USERNAME: z.string().min(1),
  MQTT_INGEST_PASSWORD: z.string().min(1),
  /** Messages held in memory while earlier ones are processed; beyond it the newest are dropped. */
  INGEST_QUEUE_LIMIT: z.coerce.number().int().min(1).max(100_000).default(1000),
  /** A claimed device silent for this long gets a DEVICE_SILENT alarm. */
  DEVICE_SILENT_AFTER_S: z.coerce.number().int().min(10).max(604_800).default(600),
  /** How often the silent check runs. */
  DEVICE_SILENT_CHECK_S: z.coerce.number().int().min(1).max(3600).default(30),
  /** Public origin of the web app: dashboard and acknowledgement links in e-mails. */
  WEB_URL: z.url(),
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535),
  MAIL_FROM: z.string().min(3).default('Sentinela <no-reply@sentinela.local>'),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  SMTP_SECURE: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  /** Minutes between reminders of an unacknowledged alarm. */
  REMINDER_INTERVAL_MIN: z.coerce.number().int().min(1).max(1440).default(30),
  /** Most reminders sent per alarm and recipient. */
  REMINDER_MAX: z.coerce.number().int().min(0).max(20).default(3),
  /** Global send rate (BullMQ limiter). */
  MAIL_RATE_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(20),
  /** E-mails per UTC day (Gmail allows 500; the default leaves headroom). */
  MAIL_DAILY_CAP: z.coerce.number().int().min(1).max(1_000_000).default(450),
  /**
   * `live` calls the API, `fixture` replays recorded fixtures (CI, e2e), `off` disables the AI worker.
   * Default `off`: a key alone never turns the paid API on, `live` must be asked for explicitly.
   */
  AI_MODE: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['live', 'fixture', 'off']).optional(),
  ),
  /** Worker only: never reaches the API process, a device or a browser. Never logged. */
  ANTHROPIC_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),
  /** Per-task models and escalation (`AI_MODEL_DIAGNOSIS`, ... `AI_ESCALATION`): see ai/routing.ts. */
  ...AI_ROUTING_ENV_SHAPE,
  /** `on` (default): weekly reports go through the Message Batches API (50% price); `off`: one normal call per site. */
  AI_WEEKLY_BATCH: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['on', 'off']).default('on'),
  ),
  /** Per-tenant monthly AI budget in USD; over it, new calls are refused (alarms are unaffected). */
  AI_TENANT_MONTHLY_BUDGET_USD: z.coerce.number().min(0).max(100_000).default(5),
  NODE_ENV: z.string().optional(),
});

/** Configuration of the worker: ingestion, alert pipeline and the SMTP sender. No HTTP or auth. */
export interface WorkerConfig extends DbConfig, MailConfig {
  readonly redisUrl: string;
  readonly mqttUrl: string;
  readonly mqttUsername: string;
  readonly mqttPassword: string;
  readonly queueLimit: number;
  readonly silentAfterS: number;
  readonly silentCheckS: number;
  readonly production: boolean;
  /** Origin only (no trailing slash). */
  readonly webUrl: string;
  readonly reminderIntervalMin: number;
  readonly reminderMax: number;
  readonly mailRatePerMinute: number;
  readonly mailDailyCap: number;
  readonly aiMode: 'live' | 'fixture' | 'off';
  /** The model of each AI task; every one is in the price table (checked at load). */
  readonly aiModels: ModelRouting['models'];
  /** False: an unusable answer is never retried on a bigger model. */
  readonly aiEscalation: boolean;
  /** False: weekly reports are one normal call per site (no Message Batch). Live mode only. */
  readonly aiWeeklyBatch: boolean;
  readonly aiTenantMonthlyBudgetUsd: number;
  readonly billing: BillingConfig;
}

/**
 * `warn` receives the one-line warnings (the process entry passes a logger; the module's second
 * load stays silent, so a removed setting is reported once).
 */
export function loadWorkerConfig(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = () => undefined,
): WorkerConfig {
  const parsed = WorkerConfigSchema.safeParse(env);
  if (!parsed.success) throw new Error(describeIssues(parsed.error));
  const d = parsed.data;
  const aiMode = d.AI_MODE ?? 'off';
  const routing = routingFromParsed(d);
  if (env['AI_MODEL']) {
    warn(
      'AI_MODEL is ignored: set AI_MODEL_DIAGNOSIS, AI_MODEL_QUESTION, AI_MODEL_HELP and AI_MODEL_WEEKLY_REPORT instead',
    );
  }
  if (aiMode === 'live' && !d.ANTHROPIC_API_KEY) {
    throw new Error('Invalid configuration: ANTHROPIC_API_KEY: required when AI_MODE is live');
  }
  return {
    databaseUrl: d.DATABASE_URL,
    redisUrl: d.REDIS_URL,
    mqttUrl: d.MQTT_URL,
    mqttUsername: d.MQTT_INGEST_USERNAME,
    mqttPassword: d.MQTT_INGEST_PASSWORD,
    queueLimit: d.INGEST_QUEUE_LIMIT,
    silentAfterS: d.DEVICE_SILENT_AFTER_S,
    silentCheckS: d.DEVICE_SILENT_CHECK_S,
    production: d.NODE_ENV === 'production',
    webUrl: new URL(d.WEB_URL).origin,
    smtpHost: d.SMTP_HOST,
    smtpPort: d.SMTP_PORT,
    mailFrom: d.MAIL_FROM,
    smtpSecure: d.SMTP_SECURE,
    ...(d.SMTP_USER ? { smtpUser: d.SMTP_USER } : {}),
    ...(d.SMTP_PASSWORD ? { smtpPassword: d.SMTP_PASSWORD } : {}),
    reminderIntervalMin: d.REMINDER_INTERVAL_MIN,
    reminderMax: d.REMINDER_MAX,
    mailRatePerMinute: d.MAIL_RATE_PER_MINUTE,
    mailDailyCap: d.MAIL_DAILY_CAP,
    aiMode,
    aiModels: routing.models,
    aiEscalation: routing.escalation,
    aiWeeklyBatch: d.AI_WEEKLY_BATCH === 'on',
    aiTenantMonthlyBudgetUsd: d.AI_TENANT_MONTHLY_BUDGET_USD,
    billing: loadBillingConfig(env),
  };
}

export const CONFIG = Symbol('CONFIG');
