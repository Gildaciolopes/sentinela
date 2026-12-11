import { describe, expect, it } from 'vitest';
import { loadConfig, loadWorkerConfig } from '../src/config.js';

const SANDBOX = 'https://api-sandbox.asaas.com/v3';
const valid = {
  DATABASE_URL: 'postgresql://user:secret@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  MQTT_URL: 'mqtt://localhost:1883',
  MQTT_ADMIN_USERNAME: 'admin',
  MQTT_ADMIN_PASSWORD: 'admin-pass',
  MQTT_HEALTH_USERNAME: 'health',
  MQTT_HEALTH_PASSWORD: 'health-pass',
  BETTER_AUTH_SECRET: 'test-only-secret-0123456789abcdef-0123456789',
  WEB_URL: 'http://localhost:3000',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
};

describe('loadConfig', () => {
  it('parses a valid environment, defaulting PORT and MAIL_FROM', () => {
    expect(loadConfig(valid)).toEqual({
      port: 4000,
      databaseUrl: valid.DATABASE_URL,
      redisUrl: valid.REDIS_URL,
      mqttUrl: valid.MQTT_URL,
      mqttAdminUsername: 'admin',
      mqttAdminPassword: 'admin-pass',
      mqttHealthUsername: 'health',
      mqttHealthPassword: 'health-pass',
      betterAuthSecret: valid.BETTER_AUTH_SECRET,
      webUrl: 'http://localhost:3000',
      smtpHost: 'localhost',
      smtpPort: 1025,
      mailFrom: 'Sentinela <no-reply@sentinela.local>',
      signInRateLimit: 10,
      invitePublicRateLimit: 10,
      leadsNotifyEmail: 'leads@sentinela.local',
      leadsIpSalt: 'dev-only-insecure-leads-salt',
      production: false,
      smtpSecure: false,
      billing: { provider: 'fake', asaasBaseUrl: SANDBOX, production: false },
    });
  });

  it('reduces WEB_URL to its origin', () => {
    expect(loadConfig({ ...valid, WEB_URL: 'https://app.example.test/x/' }).webUrl).toBe(
      'https://app.example.test',
    );
  });

  it('coerces PORT from a string', () => {
    expect(loadConfig({ ...valid, PORT: '8080' }).port).toBe(8080);
  });

  it('rejects a missing variable and names it', () => {
    const { REDIS_URL: _omit, ...rest } = valid;
    expect(() => loadConfig(rest)).toThrow(/REDIS_URL/);
  });

  it('rejects a short auth secret without echoing it', () => {
    const attempt = () => loadConfig({ ...valid, BETTER_AUTH_SECRET: 'short-secret-value' });
    expect(attempt).toThrow(/BETTER_AUTH_SECRET/);
    expect(attempt).not.toThrow(/short-secret-value/);
  });

  it('rejects an invalid PORT', () => {
    expect(() => loadConfig({ ...valid, PORT: 'abc' })).toThrow(/PORT/);
  });

  it('rejects a malformed URL without echoing its value', () => {
    const attempt = () => loadConfig({ ...valid, DATABASE_URL: 'not a url, secret-token' });
    expect(attempt).toThrow(/DATABASE_URL/);
    expect(attempt).not.toThrow(/secret-token/);
  });

  describe('production hardening', () => {
    const prod = {
      ...valid,
      NODE_ENV: 'production',
      WEB_URL: 'https://app.example.test',
      BETTER_AUTH_SECRET: 'x7Qm2pLw9Zr4Tn8Vb3Kc6Yd1Hs5Jf0Ga',
      LEADS_IP_SALT: 'k3Rz8Wq1Nd5Xv7Bt',
      BILLING_PROVIDER: 'asaas',
      ASAAS_API_KEY: 'test-key-not-real',
      ASAAS_WEBHOOK_TOKEN: 'wh-token-0123456789abcdef',
    };

    it('accepts a real secret and an https WEB_URL', () => {
      expect(loadConfig(prod).production).toBe(true);
    });

    it.each([
      'dev-only-secret-0123456789abcdef-0123456789',
      'my-insecure-secret-0123456789abcdef0123',
    ])('rejects the placeholder secret %s without echoing it', (secret) => {
      const attempt = () => loadConfig({ ...prod, BETTER_AUTH_SECRET: secret });
      expect(attempt).toThrow(/BETTER_AUTH_SECRET/);
      expect(attempt).not.toThrow(new RegExp(secret));
    });

    it('requires https', () => {
      expect(() => loadConfig({ ...prod, WEB_URL: 'http://app.example.test' })).toThrow(/WEB_URL/);
    });

    it('does not apply outside production', () => {
      const secret = 'dev-only-insecure-0123456789abcdef-0123';
      expect(loadConfig({ ...valid, BETTER_AUTH_SECRET: secret }).production).toBe(false);
    });
  });

  it('reads optional SMTP credentials and TLS flag', () => {
    const c = loadConfig({ ...valid, SMTP_USER: 'u', SMTP_PASSWORD: 'p', SMTP_SECURE: 'true' });
    expect(c).toMatchObject({ smtpUser: 'u', smtpPassword: 'p', smtpSecure: true });
    expect(loadConfig(valid).smtpUser).toBeUndefined();
  });
});

describe('loadWorkerConfig', () => {
  const worker = {
    DATABASE_URL: valid.DATABASE_URL,
    REDIS_URL: valid.REDIS_URL,
    MQTT_URL: valid.MQTT_URL,
    MQTT_INGEST_USERNAME: 'ingest',
    MQTT_INGEST_PASSWORD: 'ingest-pass',
    WEB_URL: 'https://app.example/',
    SMTP_HOST: 'mailpit',
    SMTP_PORT: '1025',
  };

  it('needs no HTTP-only variables and applies the defaults', () => {
    expect(loadWorkerConfig(worker)).toEqual({
      databaseUrl: valid.DATABASE_URL,
      redisUrl: valid.REDIS_URL,
      mqttUrl: valid.MQTT_URL,
      mqttUsername: 'ingest',
      mqttPassword: 'ingest-pass',
      queueLimit: 1000,
      silentAfterS: 600,
      silentCheckS: 30,
      production: false,
      webUrl: 'https://app.example',
      smtpHost: 'mailpit',
      smtpPort: 1025,
      mailFrom: 'Sentinela <no-reply@sentinela.local>',
      smtpSecure: false,
      reminderIntervalMin: 30,
      reminderMax: 3,
      mailRatePerMinute: 20,
      mailDailyCap: 450,
      aiMode: 'off',
      aiModels: {
        diagnosis: 'claude-haiku-5-5',
        question: 'claude-haiku-5-5',
        help: 'claude-haiku-5-5',
        weekly_report: 'claude-sonnet-5-5',
      },
      aiEscalation: true,
      aiWeeklyBatch: true,
      aiTenantMonthlyBudgetUsd: 5,
      billing: { provider: 'fake', asaasBaseUrl: SANDBOX, production: false },
    });
  });

  it('AI mode: off by default (a key alone never means live), live only when asked, fixture on request; live needs the key', () => {
    expect(loadWorkerConfig(worker).aiMode).toBe('off');
    expect(loadWorkerConfig({ ...worker, ANTHROPIC_API_KEY: 'k' }).aiMode).toBe('off');
    expect(loadWorkerConfig({ ...worker, ANTHROPIC_API_KEY: 'k', AI_MODE: '' }).aiMode).toBe('off');
    expect(loadWorkerConfig({ ...worker, ANTHROPIC_API_KEY: 'k', AI_MODE: 'live' }).aiMode).toBe(
      'live',
    );
    expect(loadWorkerConfig({ ...worker, AI_MODE: 'fixture' }).aiMode).toBe('fixture');
    expect(() => loadWorkerConfig({ ...worker, AI_MODE: 'live' })).toThrow(/ANTHROPIC_API_KEY/);
    expect(
      loadWorkerConfig({
        ...worker,
        AI_TENANT_MONTHLY_BUDGET_USD: '12.5',
      }),
    ).toMatchObject({ aiTenantMonthlyBudgetUsd: 12.5 });
  });

  it('AI routing: a model per task, escalation on by default, every model must be priced', () => {
    expect(
      loadWorkerConfig({
        ...worker,
        AI_MODEL_DIAGNOSIS: 'claude-sonnet-5-5',
        AI_MODEL_QUESTION: 'claude-opus-5-5',
        AI_MODEL_HELP: '',
        AI_MODEL_WEEKLY_REPORT: 'claude-opus-5-5',
        AI_ESCALATION: 'off',
      }),
    ).toMatchObject({
      aiModels: {
        diagnosis: 'claude-sonnet-5-5',
        question: 'claude-opus-5-5',
        help: 'claude-haiku-5-5', // empty means the default
        weekly_report: 'claude-opus-5-5',
      },
      aiEscalation: false,
    });
    expect(loadWorkerConfig({ ...worker, AI_ESCALATION: '' }).aiEscalation).toBe(true);
    expect(() => loadWorkerConfig({ ...worker, AI_ESCALATION: 'maybe' })).toThrow(/AI_ESCALATION/);
    expect(loadWorkerConfig({ ...worker, AI_WEEKLY_BATCH: 'off' }).aiWeeklyBatch).toBe(false);
    expect(loadWorkerConfig({ ...worker, AI_WEEKLY_BATCH: '' }).aiWeeklyBatch).toBe(true);
    expect(() => loadWorkerConfig({ ...worker, AI_WEEKLY_BATCH: 'maybe' })).toThrow(
      /AI_WEEKLY_BATCH/,
    );
    // an unpriced model could never be held to the budget: the config refuses it
    expect(() => loadWorkerConfig({ ...worker, AI_MODEL_HELP: 'claude-mystery-9' })).toThrow(
      /AI_MODEL_HELP.*price table/,
    );
  });

  it('AI_MODEL is gone: if it is still set, one warning says it is ignored', () => {
    const warnings: string[] = [];
    const cfg = loadWorkerConfig({ ...worker, AI_MODEL: 'claude-opus-5-5' }, (m) =>
      warnings.push(m),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/AI_MODEL is ignored/);
    expect(cfg.aiModels.diagnosis).toBe('claude-haiku-5-5');
    loadWorkerConfig(worker, (m) => warnings.push(m));
    expect(warnings).toHaveLength(1); // not set: silent
  });

  it('reads the alert settings', () => {
    const cfg = loadWorkerConfig({
      ...worker,
      REMINDER_INTERVAL_MIN: '10',
      REMINDER_MAX: '5',
      MAIL_RATE_PER_MINUTE: '60',
      MAIL_DAILY_CAP: '100',
      SMTP_USER: 'u',
      SMTP_PASSWORD: 'p',
    });
    expect([
      cfg.reminderIntervalMin,
      cfg.reminderMax,
      cfg.mailRatePerMinute,
      cfg.mailDailyCap,
    ]).toEqual([10, 5, 60, 100]);
    expect([cfg.smtpUser, cfg.smtpPassword]).toEqual(['u', 'p']);
  });

  it('the worker needs WEB_URL and SMTP_HOST to send alerts', () => {
    const { WEB_URL: _w, ...rest } = worker;
    expect(() => loadWorkerConfig(rest)).toThrow(/WEB_URL/);
    const { SMTP_HOST: _s, ...rest2 } = worker;
    expect(() => loadWorkerConfig(rest2)).toThrow(/SMTP_HOST/);
  });

  it('reads the silence limits and the queue limit', () => {
    const cfg = loadWorkerConfig({
      ...worker,
      DEVICE_SILENT_AFTER_S: '90',
      DEVICE_SILENT_CHECK_S: '5',
      INGEST_QUEUE_LIMIT: '50',
    });
    expect([cfg.silentAfterS, cfg.silentCheckS, cfg.queueLimit]).toEqual([90, 5, 50]);
  });

  it('names a missing variable without echoing values', () => {
    const { MQTT_INGEST_PASSWORD: _omit, ...rest } = worker;
    const attempt = () => loadWorkerConfig(rest);
    expect(attempt).toThrow(/MQTT_INGEST_PASSWORD/);
    expect(attempt).not.toThrow(/ingest-pass/);
  });

  it('the API config requires the broker accounts', () => {
    const { MQTT_ADMIN_PASSWORD: _a, ...rest } = valid;
    expect(() => loadConfig(rest)).toThrow(/MQTT_ADMIN_PASSWORD/);
  });
});
