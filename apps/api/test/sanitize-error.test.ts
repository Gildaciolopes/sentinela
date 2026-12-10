import { describe, expect, it } from 'vitest';
import { describeError, sanitizeError } from '../src/health/sanitize-error.js';

const withCode = (code: string, message = '') => Object.assign(new Error(message), { code });

describe('sanitizeError', () => {
  it('maps failures to coarse reasons without hosts, IPs or user names', () => {
    expect(sanitizeError(new Error('timed out after 1500 ms'))).toBe('timeout');
    expect(sanitizeError(withCode('ECONNREFUSED', 'connect ECONNREFUSED 172.18.0.3:5432'))).toBe(
      'connection refused',
    );
    expect(sanitizeError(new AggregateError([withCode('ECONNREFUSED')], ''))).toBe(
      'connection refused',
    );
    expect(sanitizeError(withCode('ENOTFOUND', 'getaddrinfo ENOTFOUND postgres'))).toBe(
      'host not found',
    );
    expect(sanitizeError(new Error('password authentication failed for user "sentinela"'))).toBe(
      'authentication failed',
    );
    expect(sanitizeError(new Error('MQTT broker not connected'))).toBe('not connected');
    expect(sanitizeError(new Error('something odd at 10.0.0.1'))).toBe('unavailable');
  });

  it('falls back for unknown values', () => {
    expect(sanitizeError(undefined)).toBe('unknown error');
    expect(sanitizeError({ foo: 1 })).toBe('unknown error');
  });
});

describe('describeError', () => {
  it('strips credentials from URLs', () => {
    expect(describeError(new Error('failed redis://:pw@host:6379 now'))).toBe(
      'failed redis://***@host:6379 now',
    );
  });

  it('collapses whitespace and truncates to 200 characters', () => {
    const out = describeError(new Error(`a\n b ${'z'.repeat(500)}`));
    expect(out.length).toBe(200);
    expect(out.endsWith('...')).toBe(true);
    expect(out).not.toContain('\n');
  });
});
