import { describe, expect, it } from 'vitest';
import { assertNotProduction } from '../src/seed-guard.js';

describe('seed guard', () => {
  it('refuses NODE_ENV=production', () => {
    expect(() => assertNotProduction({ NODE_ENV: 'production' })).toThrow(/Refusing to seed/);
  });
  it('allows development and an unset environment', () => {
    expect(() => assertNotProduction({ NODE_ENV: 'development' })).not.toThrow();
    expect(() => assertNotProduction({})).not.toThrow();
  });
});
