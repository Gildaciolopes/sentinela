import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import en from '../messages/en.json';
import ptBR from '../messages/pt-BR.json';
import {
  billingErrorKey,
  buildQuoteRequest,
  canCheckout,
  debounce,
  digitsOnly,
  emptyCounts,
  formatBRL,
  isValidCnpj,
  isValidCpf,
  isValidCpfCnpj,
  newConfiguratorSite,
  parseCount,
  parseHelpJob,
  parseNotice,
  statusChipClass,
  statusToken,
  suggestedDevices,
  tierBreakdown,
  validateAllocations,
  validateQuantity,
} from '../src/lib/billing';

describe('validateAllocations', () => {
  const rows = (a: number, b: number) => [
    { siteId: 'a', devices: a, claimed: 1 },
    { siteId: 'b', devices: b, claimed: 0 },
  ];

  it('accepts a sum within the pool', () => {
    expect(validateAllocations(rows(2, 1), 3)).toMatchObject({ ok: true, sum: 3, overPool: false });
    expect(validateAllocations(rows(1, 0), 5).ok).toBe(true);
  });

  it('rejects a sum above the pool', () => {
    const check = validateAllocations(rows(3, 1), 3);
    expect(check).toMatchObject({ ok: false, sum: 4, overPool: true });
  });

  it('rejects a site below its claimed devices', () => {
    const check = validateAllocations(rows(0, 2), 5);
    expect(check.ok).toBe(false);
    expect(check.belowClaimed).toEqual(['a']);
  });

  it('rejects empty, fractional and negative values', () => {
    expect(validateAllocations(rows(parseCount(''), 1), 5).invalid).toEqual(['a']);
    expect(validateAllocations(rows(1.5, 1), 5).invalid).toEqual(['a']);
    expect(validateAllocations(rows(1, -1), 5).invalid).toEqual(['b']);
  });
});

describe('validateQuantity', () => {
  it('requires 1..1000 and not below the claimed devices', () => {
    expect(validateQuantity(5, 3)).toBe('ok');
    expect(validateQuantity(3, 3)).toBe('ok');
    expect(validateQuantity(2, 3)).toBe('belowClaimed');
    expect(validateQuantity(0, 0)).toBe('invalid');
    expect(validateQuantity(Number.NaN, 0)).toBe('invalid');
    expect(validateQuantity(1001, 0)).toBe('tooMany');
  });
});

describe('parseCount', () => {
  it('reads whole numbers only', () => {
    expect(parseCount('12')).toBe(12);
    expect(parseCount(' 3 ')).toBe(3);
    expect(parseCount('')).toBeNaN();
    expect(parseCount('1.5')).toBeNaN();
    expect(parseCount('-1')).toBeNaN();
  });
});

describe('CPF and CNPJ', () => {
  it('validates CPF check digits', () => {
    expect(isValidCpf('52998224725')).toBe(true);
    expect(isValidCpf('52998224726')).toBe(false);
    expect(isValidCpf('11111111111')).toBe(false);
    expect(isValidCpf('1234567890')).toBe(false);
  });

  it('validates CNPJ check digits', () => {
    expect(isValidCnpj('11222333000181')).toBe(true);
    expect(isValidCnpj('11222333000182')).toBe(false);
    expect(isValidCnpj('00000000000000')).toBe(false);
  });

  it('ignores punctuation and picks the kind by digit count', () => {
    expect(digitsOnly('529.982.247-25')).toBe('52998224725');
    expect(isValidCpfCnpj('529.982.247-25')).toBe(true);
    expect(isValidCpfCnpj('11.222.333/0001-81')).toBe(true);
    expect(isValidCpfCnpj('123')).toBe(false);
    expect(isValidCpfCnpj('')).toBe(false);
  });
});

describe('debounce', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('runs only the last call after the quiet period', () => {
    const fn = vi.fn();
    const d = debounce(fn, 400);
    d.call(1);
    vi.advanceTimersByTime(300);
    d.call(2);
    vi.advanceTimersByTime(300);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(2);
  });

  it('cancel drops the pending call', () => {
    const fn = vi.fn();
    const d = debounce(fn, 100);
    d.call('x');
    d.cancel();
    vi.advanceTimersByTime(500);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('status mapping', () => {
  it('maps each status to a semantic token', () => {
    expect(statusToken('ACTIVE')).toBe('ok');
    expect(statusToken('PENDING')).toBe('warning');
    expect(statusToken('OVERDUE')).toBe('alarm');
    expect(statusToken('NONE')).toBe('muted');
    expect(statusToken('CANCELED')).toBe('muted');
  });

  it('uses only theme tokens in the chip classes', () => {
    expect(statusChipClass('OVERDUE')).toContain('text-state-alarm');
    expect(statusChipClass('ACTIVE')).toContain('bg-state-ok-surface');
    expect(statusChipClass('NONE')).not.toMatch(/#|rgb|red|green/);
  });

  it('offers checkout only without a live subscription', () => {
    expect(canCheckout('NONE')).toBe(true);
    expect(canCheckout('CANCELED')).toBe(true);
    expect(canCheckout('ACTIVE')).toBe(false);
    expect(canCheckout('OVERDUE')).toBe(false);
    expect(canCheckout('PENDING')).toBe(false);
  });
});

describe('configurator request', () => {
  it('drops zero counts, trims names and falls back for an empty name', () => {
    const a = newConfiguratorSite('  Loja A  ');
    a.equipment.freezer = 2;
    a.equipment.cold_room = 1;
    const b = newConfiguratorSite('');
    const body = buildQuoteRequest([a, b], 'Unidade');
    expect(body.sites[0]).toEqual({
      name: 'Loja A',
      equipment: [
        { kind: 'cold_room', count: 1 },
        { kind: 'freezer', count: 2 },
      ],
    });
    expect(body.sites[1]).toEqual({ name: 'Unidade 2', equipment: [] });
  });

  it('clamps counts to 0..50 and suggests one device per equipment', () => {
    const s = newConfiguratorSite('x');
    s.equipment.freezer = 99;
    s.equipment.display_fridge = -3;
    expect(buildQuoteRequest([s]).sites[0]!.equipment).toEqual([{ kind: 'freezer', count: 50 }]);
    expect(suggestedDevices(s)).toBe(50);
    expect(Object.values(emptyCounts())).toEqual([0, 0, 0, 0]);
  });
});

describe('tierBreakdown', () => {
  const pricing = {
    currency: 'BRL' as const,
    illustrative: true,
    tiers: [
      { from: 1, to: 5, unitCents: 4900 },
      { from: 6, to: 20, unitCents: 3900 },
      { from: 21, to: null, unitCents: 2900 },
    ],
  };

  it('splits a device total marginally across tiers', () => {
    const lines = tierBreakdown(pricing, 7);
    expect(lines.map((l) => [l.devices, l.subtotalCents])).toEqual([
      [5, 24500],
      [2, 7800],
    ]);
    expect(lines.reduce((s, l) => s + l.subtotalCents, 0)).toBe(32300);
  });

  it('handles the open tier and zero devices', () => {
    expect(tierBreakdown(pricing, 25).at(-1)).toMatchObject({ devices: 5, subtotalCents: 14500 });
    expect(tierBreakdown(pricing, 0)).toEqual([]);
  });
});

describe('errors, help and notice parsing', () => {
  it('maps API failures to message keys', () => {
    expect(billingErrorKey(409, 'POOL_FULL')).toBe('poolFull');
    expect(billingErrorKey(409, 'CONFLICT')).toBe('conflict');
    expect(billingErrorKey(409, 'BELOW_CLAIMED')).toBe('belowClaimed');
    expect(billingErrorKey(403, 'FORBIDDEN')).toBe('forbidden');
    expect(billingErrorKey(429, 'RATE_LIMITED')).toBe('rateLimit');
    expect(billingErrorKey(400, 'VALIDATION')).toBe('validation');
    expect(billingErrorKey(500, 'UNKNOWN')).toBe('generic');
  });

  it('parses a help job and rejects junk', () => {
    expect(parseHelpJob({ status: 'pending', answer: null })).toEqual({
      status: 'pending',
      answer: null,
    });
    const answered = parseHelpJob({
      status: 'answered',
      answer: { answer: 'Sim.', confidence: 0.8, usedData: [] },
    });
    expect(answered?.answer?.answer).toBe('Sim.');
    expect(parseHelpJob({ status: 'weird' })).toBeNull();
    expect(parseHelpJob(null)).toBeNull();
  });

  it('reads the notice status', () => {
    expect(parseNotice({ subscriptionStatus: 'OVERDUE' })).toBe('OVERDUE');
    expect(parseNotice({ subscriptionStatus: 'x' })).toBeNull();
    expect(parseNotice(null)).toBeNull();
  });

  it('formats BRL per locale', () => {
    expect(formatBRL(4900, 'pt-BR').replace(/\s/g, ' ')).toBe('R$ 49,00');
    expect(formatBRL(4900, 'en')).toContain('49.00');
  });
});

describe('billing messages', () => {
  const walk = (value: unknown, prefix = ''): string[] =>
    value !== null && typeof value === 'object'
      ? Object.entries(value).flatMap(([k, v]) => walk(v, prefix ? `${prefix}.${k}` : k))
      : [prefix];
  const pick = (m: Record<string, unknown>) =>
    ({ Billing: m.Billing, Pricing: m.Pricing, Nav: m.Nav }) as unknown;

  it('have identical key sets in both languages', () => {
    expect(walk(pick(ptBR)).sort()).toEqual(walk(pick(en)).sort());
  });

  it('cover every status, invoice state and equipment kind used by the UI', () => {
    for (const m of [ptBR, en]) {
      for (const s of ['NONE', 'PENDING', 'ACTIVE', 'OVERDUE', 'CANCELED']) {
        expect(m.Billing.status).toHaveProperty(s);
      }
      for (const s of ['PENDING', 'CONFIRMED', 'RECEIVED', 'OVERDUE', 'REFUNDED', 'CANCELED']) {
        expect(m.Billing.invoices.state).toHaveProperty(s);
      }
      for (const k of ['cold_room', 'freezer', 'display_fridge', 'reach_in_fridge']) {
        expect(m.Billing.equipment).toHaveProperty(k);
      }
    }
  });
});
