import { describe, expect, it } from 'vitest';

import en from '../messages/en.json';
import ptBR from '../messages/pt-BR.json';

function keys(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object') return [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
    keys(v, prefix ? `${prefix}.${k}` : k),
  );
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
}

function flat(value: unknown, prefix = ''): Record<string, string> {
  if (typeof value === 'string') return { [prefix]: value };
  return Object.entries(value as Record<string, unknown>).reduce(
    (acc, [k, v]) => ({ ...acc, ...flat(v, prefix ? `${prefix}.${k}` : k) }),
    {},
  );
}

describe('message files', () => {
  it('have identical key sets in pt-BR and en', () => {
    expect(keys(ptBR).sort()).toEqual(keys(en).sort());
  });

  it('use the same ICU placeholders per key and have no empty strings', () => {
    const a = flat(ptBR);
    const b = flat(en);
    for (const key of Object.keys(a)) {
      expect(a[key]!.length, key).toBeGreaterThan(0);
      expect(b[key]!.length, key).toBeGreaterThan(0);
      expect(placeholders(a[key]!), key).toEqual(placeholders(b[key]!));
    }
  });
});
