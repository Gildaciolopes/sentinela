import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const valid = {
  DATABASE_URL: 'postgresql://user:secret@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  MQTT_URL: 'mqtt://localhost:1883',
};

describe('loadConfig', () => {
  it('parses a valid environment and defaults PORT to 4000', () => {
    expect(loadConfig(valid)).toEqual({
      port: 4000,
      databaseUrl: valid.DATABASE_URL,
      redisUrl: valid.REDIS_URL,
      mqttUrl: valid.MQTT_URL,
    });
  });

  it('coerces PORT from a string', () => {
    expect(loadConfig({ ...valid, PORT: '8080' }).port).toBe(8080);
  });

  it('rejects a missing variable and names it', () => {
    const { REDIS_URL: _omit, ...rest } = valid;
    expect(() => loadConfig(rest)).toThrow(/REDIS_URL/);
  });

  it('rejects an invalid PORT', () => {
    expect(() => loadConfig({ ...valid, PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ ...valid, PORT: '70000' })).toThrow(/PORT/);
  });

  it('rejects a malformed URL without echoing its value', () => {
    const attempt = () => loadConfig({ ...valid, DATABASE_URL: 'not a url, secret-token' });
    expect(attempt).toThrow(/DATABASE_URL/);
    expect(attempt).not.toThrow(/secret-token/);
  });
});
