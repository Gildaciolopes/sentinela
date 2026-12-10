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
});
