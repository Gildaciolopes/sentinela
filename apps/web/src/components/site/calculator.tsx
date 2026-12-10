'use client';

import { Minus, Plus } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useMemo, useState } from 'react';

import { StatCounter } from '@/components/motion/stat-counter';
import {
  DEFAULT_INPUT,
  LIMITS,
  SENSITIVITIES,
  calculateLoss,
  formatBRL,
  sanitize,
  type CalculatorInput,
  type Sensitivity,
} from '@/lib/loss-calculator';
import { cn } from '@/lib/utils';

type NumericKey = keyof typeof LIMITS;

const SENSITIVITY_KEY: Record<Sensitivity, string> = {
  frozen: 'sensitivityFrozen',
  dairyMeat: 'sensitivityDairyMeat',
  bakery: 'sensitivityBakery',
};

/** Number input with a visible label, unit, optional hint and minus/plus steppers. */
function NumberField({
  name,
  label,
  unit,
  hint,
  value,
  onChange,
}: {
  name: NumericKey;
  label: string;
  unit: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const t = useTranslations('Landing.calculator');
  const id = useId();
  const limit = LIMITS[name];
  const hintId = hint ? `${id}-hint` : undefined;

  const bump = (direction: 1 | -1) => {
    const current = sanitize(Number(value), limit.min, limit.max, limit.min);
    onChange(String(sanitize(current + direction * limit.step, limit.min, limit.max)));
  };

  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <div className="flex">
        <button
          type="button"
          aria-label={t('decrease', { field: label })}
          onClick={() => bump(-1)}
          className="flex size-10 shrink-0 items-center justify-center rounded-l-md border border-r-0 border-input bg-card hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <Minus className="size-4" aria-hidden />
        </button>
        <input
          id={id}
          name={name}
          data-testid={`calc-${name}`}
          type="number"
          inputMode="decimal"
          min={limit.min}
          max={limit.max}
          step={limit.step}
          value={value}
          aria-describedby={hintId}
          onChange={(e) => onChange(e.target.value)}
          className="h-10 min-w-0 flex-1 border border-input bg-card px-3 text-center text-base tabular-nums outline-none [appearance:textfield] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
        <button
          type="button"
          aria-label={t('increase', { field: label })}
          onClick={() => bump(1)}
          className="flex size-10 shrink-0 items-center justify-center rounded-r-md border border-l-0 border-input bg-card hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <Plus className="size-4" aria-hidden />
        </button>
        <span className="ml-2 flex w-16 items-center font-mono text-xs text-muted-foreground">
          {unit}
        </span>
      </div>
      {hint ? (
        <p id={hintId} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

function ShareBar({ share, tone }: { share: number; tone: 'alarm' | 'ok' }) {
  return (
    <div aria-hidden="true" className="mt-2 h-1.5 w-full bg-muted">
      <div
        className={cn(
          'h-full transition-[width] duration-500',
          tone === 'alarm' ? 'bg-state-alarm' : 'bg-state-ok',
        )}
        style={{ width: `${Math.round(share * 100)}%` }}
      />
    </div>
  );
}

export function LossCalculator() {
  const t = useTranslations('Landing.calculator');
  const locale = useLocale();
  const [fields, setFields] = useState<Record<NumericKey, string>>({
    equipments: String(DEFAULT_INPUT.equipments),
    stockValue: String(DEFAULT_INPUT.stockValue),
    hoursWithout: String(DEFAULT_INPUT.hoursWithout),
    minutesWith: String(DEFAULT_INPUT.minutesWith),
    failuresPerYear: String(DEFAULT_INPUT.failuresPerYear),
  });
  const [sensitivity, setSensitivity] = useState<Sensitivity>(DEFAULT_INPUT.sensitivity);
  const sensitivityId = useId();

  const result = useMemo(() => {
    const input: CalculatorInput = {
      equipments: Number(fields.equipments),
      stockValue: Number(fields.stockValue),
      hoursWithout: Number(fields.hoursWithout),
      minutesWith: Number(fields.minutesWith),
      failuresPerYear: Number(fields.failuresPerYear),
      sensitivity,
    };
    return calculateLoss(input);
  }, [fields, sensitivity]);

  const set = (name: NumericKey) => (value: string) =>
    setFields((prev) => ({ ...prev, [name]: value }));
  const money = (v: number) => formatBRL(v, locale);
  const percent = (share: number) =>
    new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(share);

  const number = (name: NumericKey, unit: string, hint?: string) => (
    <NumberField
      name={name}
      label={t(name)}
      unit={unit}
      hint={hint}
      value={fields[name]}
      onChange={set(name)}
    />
  );

  return (
    <div className="grid gap-px border border-border bg-border lg:grid-cols-[1fr_1fr]">
      <form
        data-testid="calculator-inputs"
        aria-label={t('inputsTitle')}
        onSubmit={(e) => e.preventDefault()}
        className="grid content-start gap-5 bg-background p-5 sm:p-6"
      >
        <h3 className="font-mono text-xs tracking-[0.14em] text-muted-foreground uppercase">
          {t('inputsTitle')}
        </h3>
        {number('equipments', t('equipmentsUnit'))}
        {number('stockValue', t('stockValueUnit'))}
        <div className="grid gap-1.5">
          <label htmlFor={sensitivityId} className="text-sm font-medium">
            {t('sensitivity')}
          </label>
          <select
            id={sensitivityId}
            name="sensitivity"
            data-testid="calc-sensitivity"
            value={sensitivity}
            onChange={(e) => setSensitivity(e.target.value as Sensitivity)}
            className="h-10 rounded-md border border-input bg-card px-3 text-base outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {SENSITIVITIES.map((key) => (
              <option key={key} value={key}>
                {t(SENSITIVITY_KEY[key])}
              </option>
            ))}
          </select>
        </div>
        {number('hoursWithout', t('hoursWithoutUnit'), t('hoursWithoutHint'))}
        {number('minutesWith', t('minutesWithUnit'))}
        {number('failuresPerYear', t('failuresPerYearUnit'), t('failuresPerYearHint'))}
      </form>

      <div data-testid="calculator-results" className="grid content-start gap-6 bg-card p-5 sm:p-6">
        <h3 className="font-mono text-xs tracking-[0.14em] text-muted-foreground uppercase">
          {t('resultsTitle')}
        </h3>

        <div>
          <p className="text-sm font-medium">{t('perFailure')}</p>
          <div className="mt-2 grid grid-cols-2 gap-4">
            <div>
              <p className="text-xs text-muted-foreground">{t('without')}</p>
              <StatCounter
                testId="calc-loss-without"
                value={result.lossPerFailureWithout}
                locale={locale}
                format={money}
                className="text-2xl font-semibold text-state-alarm sm:text-3xl"
              />
              <ShareBar share={result.shareWithout} tone="alarm" />
              <p className="mt-1 text-xs text-muted-foreground">
                {t('shareLost', { share: percent(result.shareWithout) })}
              </p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('with')}</p>
              <StatCounter
                testId="calc-loss-with"
                value={result.lossPerFailureWith}
                locale={locale}
                format={money}
                className="text-2xl font-semibold text-state-ok sm:text-3xl"
              />
              <ShareBar share={result.shareWith} tone="ok" />
              <p className="mt-1 text-xs text-muted-foreground">
                {t('shareLost', { share: percent(result.shareWith) })}
              </p>
            </div>
          </div>
        </div>

        <div className="border-t border-border pt-5">
          <p className="text-sm font-medium">{t('perYear')}</p>
          <div className="mt-2 grid grid-cols-2 gap-4">
            <div>
              <p className="text-xs text-muted-foreground">{t('without')}</p>
              <StatCounter
                testId="calc-year-without"
                value={result.yearlyWithout}
                locale={locale}
                format={money}
                className="text-xl font-semibold"
              />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('with')}</p>
              <StatCounter
                testId="calc-year-with"
                value={result.yearlyWith}
                locale={locale}
                format={money}
                className="text-xl font-semibold"
              />
            </div>
          </div>
        </div>

        <div
          className="border border-border bg-state-ok-surface p-4 text-foreground"
          aria-live="polite"
        >
          <p className="text-sm font-medium">{t('difference')}</p>
          <StatCounter
            testId="calc-difference"
            value={result.yearlyDifference}
            locale={locale}
            format={money}
            className="mt-1 block text-3xl font-semibold sm:text-4xl"
          />
          <p className="mt-1 text-xs">{t('differenceText')}</p>
        </div>

        <p className="text-xs text-muted-foreground">
          {t('totalStock')}: <span className="tabular-nums">{money(result.totalStock)}</span>
        </p>
      </div>

      <p
        data-testid="calculator-model"
        className="bg-background p-5 text-xs text-muted-foreground sm:px-6 lg:col-span-2"
      >
        <strong className="font-medium text-foreground">{t('modelTitle')}.</strong> {t('modelText')}
      </p>
    </div>
  );
}
