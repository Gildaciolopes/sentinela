import { describe, expect, it } from 'vitest';
import { sanitizeError } from '../src/health/sanitize-error.js';

describe('sanitizeError', () => {
  it('strips credentials from URLs', () => {
    expect(sanitizeError(new Error('failed redis://:pw@host:6379 now'))).toBe(
      'failed redis://***@host:6379 now',
    );
  });

  it('collapses whitespace and truncates to 200 characters', () => {
    const out = sanitizeError(new Error(`a\n b ${'z'.repeat(500)}`));
    expect(out.length).toBe(200);
    expect(out.endsWith('...')).toBe(true);
    expect(out).not.toContain('\n');
  });

  it('uses the first inner message of an empty AggregateError', () => {
    const err = new AggregateError([new Error('connect ECONNREFUSED 127.0.0.1:5432')], '');
    expect(sanitizeError(err)).toBe('connect ECONNREFUSED 127.0.0.1:5432');
  });

  it('falls back for unknown values', () => {
    expect(sanitizeError(undefined)).toBe('unknown error');
    expect(sanitizeError({ foo: 1 })).toBe('unknown error');
  });
});
