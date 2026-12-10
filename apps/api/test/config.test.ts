import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const valid = {
  DATABASE_URL: 'postgresql://user:secret@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  MQTT_URL: 'mqtt://localhost:1883',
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
      betterAuthSecret: valid.BETTER_AUTH_SECRET,
      webUrl: 'http://localhost:3000',
      smtpHost: 'localhost',
      smtpPort: 1025,
      mailFrom: 'Sentinela <no-reply@sentinela.local>',
      signInRateLimit: 10,
      invitePublicRateLimit: 10,
      production: false,
      smtpSecure: false,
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
