import { describe, expect, it } from 'vitest';

import en from '../messages/en.json';
import ptBR from '../messages/pt-BR.json';
import {
  DEFAULT_INPUT,
  SENSITIVITIES,
  SPOILAGE_CURVES,
  calculateLoss,
  formatBRL,
  sanitize,
  spoilageShare,
  type CalculatorInput,
} from '../src/lib/loss-calculator';

const base: CalculatorInput = { ...DEFAULT_INPUT };

describe('spoilageShare', () => {
  it('is 0 at 0 hours and 1 past the last point, for every sensitivity', () => {
    for (const s of SENSITIVITIES) {
      expect(spoilageShare(s, 0)).toBe(0);
      expect(spoilageShare(s, 1000)).toBe(1);
    }
  });

  it('interpolates linearly between curve points', () => {
    // frozen: 0.5 h -> 0.15, 1 h -> 0.4; the middle is 0.275
    expect(spoilageShare('frozen', 0.75)).toBeCloseTo(0.275, 10);
    // dairyMeat: 2 h -> 0.2, 4 h -> 0.6; 3 h is 0.4
    expect(spoilageShare('dairyMeat', 3)).toBeCloseTo(0.4, 10);
  });

  it('never decreases with time and stays within 0..1', () => {
    for (const s of SENSITIVITIES) {
      let previous = 0;
      for (let h = 0; h <= 24; h += 0.25) {
        const share = spoilageShare(s, h);
        expect(share).toBeGreaterThanOrEqual(previous);
        expect(share).toBeLessThanOrEqual(1);
        previous = share;
      }
    }
  });

  it('treats negative and non-finite hours as zero', () => {
    expect(spoilageShare('bakery', -3)).toBe(0);
    expect(spoilageShare('bakery', Number.NaN)).toBe(0);
  });

  it('matches the numbers the page text states', () => {
    expect(spoilageShare('frozen', 1)).toBeCloseTo(0.4, 10);
    expect(spoilageShare('frozen', 4)).toBe(1);
    expect(spoilageShare('dairyMeat', 2)).toBeCloseTo(0.2, 10);
    expect(spoilageShare('dairyMeat', 8)).toBe(1);
    expect(spoilageShare('bakery', 4)).toBeCloseTo(0.25, 10);
    expect(spoilageShare('bakery', 16)).toBe(1);
    for (const text of [ptBR.Landing.calculator.modelText, en.Landing.calculator.modelText]) {
      expect(text).toContain('40%');
      expect(text).toContain('20%');
      expect(text).toContain('25%');
    }
  });

  it('starts every curve at [0, 0]', () => {
    for (const s of SENSITIVITIES) expect(SPOILAGE_CURVES[s][0]).toEqual([0, 0]);
  });
});

describe('calculateLoss', () => {
  it('computes the defaults: R$ 5,000, 10 h vs 15 min, dairy and meat, 2 failures', () => {
    const r = calculateLoss(base);
    // 10 h is past the 8 h point: everything lost. 15 min = 0.25 h -> 0.0125 of the stock.
    expect(r.shareWithout).toBe(1);
    expect(r.shareWith).toBeCloseTo(0.0125, 10);
    expect(r.lossPerFailureWithout).toBe(5000);
    expect(r.lossPerFailureWith).toBe(62.5);
    expect(r.yearlyWithout).toBe(10000);
    expect(r.yearlyWith).toBe(125);
    expect(r.yearlyDifference).toBe(9875);
    expect(r.totalStock).toBe(15000);
  });

  it('scales with the stock value and the number of failures', () => {
    const r = calculateLoss({ ...base, stockValue: 10000, failuresPerYear: 4 });
    expect(r.lossPerFailureWithout).toBe(10000);
    expect(r.yearlyWithout).toBe(40000);
    expect(r.yearlyDifference).toBeCloseTo(r.yearlyWithout - r.yearlyWith, 2);
  });

  it('has a different loss per product sensitivity for the same hours', () => {
    const at = (sensitivity: CalculatorInput['sensitivity']) =>
      calculateLoss({ ...base, sensitivity, hoursWithout: 3 }).lossPerFailureWithout;
    expect(at('frozen')).toBeGreaterThan(at('dairyMeat'));
    expect(at('dairyMeat')).toBeGreaterThan(at('bakery'));
  });

  it('never lets an alert cost more than no alert', () => {
    const r = calculateLoss({ ...base, hoursWithout: 0.5, minutesWith: 600 });
    expect(r.lossPerFailureWith).toBeLessThanOrEqual(r.lossPerFailureWithout);
    expect(r.yearlyDifference).toBeGreaterThanOrEqual(0);
  });

  it('is zero when nothing is at stake', () => {
    expect(calculateLoss({ ...base, stockValue: 0 }).yearlyDifference).toBe(0);
    expect(calculateLoss({ ...base, failuresPerYear: 0 }).yearlyWithout).toBe(0);
    expect(calculateLoss({ ...base, hoursWithout: 0 }).lossPerFailureWithout).toBe(0);
  });

  it('survives empty, negative and absurd input', () => {
    const r = calculateLoss({
      equipments: Number.NaN,
      stockValue: -50,
      hoursWithout: Number.POSITIVE_INFINITY,
      minutesWith: -1,
      failuresPerYear: 1e9,
      sensitivity: 'frozen',
    });
    for (const v of Object.values(r)) expect(Number.isFinite(v)).toBe(true);
    expect(r.lossPerFailureWithout).toBe(0); // negative stock is clamped to 0
    expect(r.totalStock).toBe(0);
  });

  it('clamps failures per year to the documented maximum', () => {
    const r = calculateLoss({ ...base, failuresPerYear: 10_000 });
    expect(r.yearlyWithout).toBe(5000 * 52);
  });
});

describe('sanitize', () => {
  it('clamps and falls back', () => {
    expect(sanitize(5, 1, 3)).toBe(3);
    expect(sanitize(-5, 1, 3)).toBe(1);
    expect(sanitize(Number.NaN, 1, 3, 2)).toBe(2);
    expect(sanitize(2, 1, 3)).toBe(2);
  });
});

describe('formatBRL', () => {
  const norm = (s: string) => s.replace(/\s/g, ' ');
  it('formats reais in pt-BR and en, without decimals', () => {
    expect(norm(formatBRL(1234.4, 'pt-BR'))).toBe('R$ 1.234');
    expect(norm(formatBRL(1234.4, 'en'))).toBe('R$1,234');
  });
  it('shows zero for a non-finite value', () => {
    expect(norm(formatBRL(Number.NaN, 'pt-BR'))).toBe('R$ 0');
  });
});
