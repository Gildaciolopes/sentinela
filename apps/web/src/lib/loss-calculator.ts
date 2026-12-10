/**
 * Stock-loss calculator (public landing page). Pure functions, no I/O: everything runs in the
 * visitor's browser and nothing is sent anywhere.
 *
 * The spoilage curves are an ILLUSTRATIVE model, not food-safety guidance and not a guarantee:
 * each one says what share of one equipment's stock is lost after N hours above the safe limit,
 * linearly interpolated between a few points. Real losses depend on the product, the load, how
 * full the equipment is and how the door was handled. The page says so next to the results.
 *
 * Assumption: each failure takes down one equipment; "failures per year" counts events across the
 * whole business. The number of equipments only sets the total refrigerated stock shown.
 */

export const SENSITIVITIES = ['frozen', 'dairyMeat', 'bakery'] as const;
export type Sensitivity = (typeof SENSITIVITIES)[number];

/** [hours above the limit, share of the stock lost 0..1]; first point is always [0, 0]. */
export type CurvePoint = readonly [hours: number, lost: number];

export const SPOILAGE_CURVES: Record<Sensitivity, readonly CurvePoint[]> = {
  // Ice cream and frozen goods: thawing is quickly irreversible.
  frozen: [
    [0, 0],
    [0.5, 0.15],
    [1, 0.4],
    [2, 0.8],
    [4, 1],
  ],
  // Dairy, fresh meat, fresh cheese: the usual two-hour rule of thumb is where losses start.
  dairyMeat: [
    [0, 0],
    [1, 0.05],
    [2, 0.2],
    [4, 0.6],
    [6, 0.9],
    [8, 1],
  ],
  // Pastry with cream, fillings and cakes: slower, but cream goes first.
  bakery: [
    [0, 0],
    [2, 0.05],
    [4, 0.25],
    [8, 0.6],
    [12, 0.9],
    [16, 1],
  ],
};

export interface CalculatorInput {
  equipments: number;
  /** Stock value per equipment, in BRL. */
  stockValue: number;
  /** Hours until someone notices a failure when nothing alerts them (default: overnight). */
  hoursWithout: number;
  /** Minutes until someone notices with an alert reaching their phone. */
  minutesWith: number;
  sensitivity: Sensitivity;
  /** Failures per year in the whole business. */
  failuresPerYear: number;
}

export const DEFAULT_INPUT: CalculatorInput = {
  equipments: 3,
  stockValue: 5000,
  hoursWithout: 10,
  minutesWith: 15,
  sensitivity: 'dairyMeat',
  failuresPerYear: 2,
};

export const LIMITS = {
  equipments: { min: 1, max: 500, step: 1 },
  stockValue: { min: 0, max: 10_000_000, step: 500 },
  hoursWithout: { min: 0, max: 168, step: 1 },
  minutesWith: { min: 0, max: 1440, step: 5 },
  failuresPerYear: { min: 0, max: 52, step: 1 },
} as const;

export interface CalculatorResult {
  /** Total refrigerated stock: equipments x value per equipment. */
  totalStock: number;
  lossPerFailureWithout: number;
  lossPerFailureWith: number;
  yearlyWithout: number;
  yearlyWith: number;
  /** Yearly loss that earlier notice would avoid in this model. */
  yearlyDifference: number;
  /** Shares lost per failure, 0..1. */
  shareWithout: number;
  shareWith: number;
}

/** Finite number inside [min, max]; anything else (NaN, empty field) becomes `fallback`. */
export function sanitize(value: number, min: number, max: number, fallback = min): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** Share of the stock lost after `hours` above the limit, for a sensitivity (0..1). */
export function spoilageShare(sensitivity: Sensitivity, hours: number): number {
  const curve = SPOILAGE_CURVES[sensitivity];
  const h = sanitize(hours, 0, Number.POSITIVE_INFINITY, 0);
  const last = curve[curve.length - 1]!;
  if (h >= last[0]) return last[1];
  for (let i = 1; i < curve.length; i += 1) {
    const [h1, s1] = curve[i]!;
    if (h <= h1) {
      const [h0, s0] = curve[i - 1]!;
      return s0 + ((s1 - s0) * (h - h0)) / (h1 - h0);
    }
  }
  return last[1];
}

/** Round to cents so sums of displayed values stay consistent. */
const cents = (v: number) => Math.round(v * 100) / 100;

export function calculateLoss(input: CalculatorInput): CalculatorResult {
  const equipments = Math.round(
    sanitize(input.equipments, LIMITS.equipments.min, LIMITS.equipments.max, 1),
  );
  const stockValue = sanitize(input.stockValue, LIMITS.stockValue.min, LIMITS.stockValue.max, 0);
  const hoursWithout = sanitize(
    input.hoursWithout,
    LIMITS.hoursWithout.min,
    LIMITS.hoursWithout.max,
    0,
  );
  const minutesWith = sanitize(
    input.minutesWith,
    LIMITS.minutesWith.min,
    LIMITS.minutesWith.max,
    0,
  );
  const failures = sanitize(
    input.failuresPerYear,
    LIMITS.failuresPerYear.min,
    LIMITS.failuresPerYear.max,
    0,
  );

  const shareWithout = spoilageShare(input.sensitivity, hoursWithout);
  // An alert cannot make things worse: never more loss than doing nothing.
  const shareWith = Math.min(shareWithout, spoilageShare(input.sensitivity, minutesWith / 60));

  const lossPerFailureWithout = cents(stockValue * shareWithout);
  const lossPerFailureWith = cents(stockValue * shareWith);
  const yearlyWithout = cents(lossPerFailureWithout * failures);
  const yearlyWith = cents(lossPerFailureWith * failures);

  return {
    totalStock: cents(stockValue * equipments),
    lossPerFailureWithout,
    lossPerFailureWith,
    yearlyWithout,
    yearlyWith,
    yearlyDifference: cents(yearlyWithout - yearlyWith),
    shareWithout,
    shareWith,
  };
}

/** BRL in the active locale (`R$ 1.234` in pt-BR, `R$1,234` in en), no decimals. */
export function formatBRL(value: number, locale: string): string {
  return new Intl.NumberFormat(locale === 'en' ? 'en-US' : locale, {
    style: 'currency',
    currency: 'BRL',
    maximumFractionDigits: 0,
  }).format(Number.isFinite(value) ? value : 0);
}
