'use client';

import { springs } from '@usefluid/motion';
import { useReducedMotion, useSpring } from '@usefluid/motion/react';
import { useRef, useState } from 'react';

/** Text of one counter frame: fixed decimals in the visitor's locale, optional unit suffix. */
export function formatCounter(
  value: number | null,
  locale: string,
  decimals: number,
  suffix: string,
  format?: (value: number) => string,
): string {
  if (value === null) return '—';
  if (format) return format(value);
  const n = new Intl.NumberFormat(locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${n.format(value)}${suffix}`;
}

/**
 * A number that rolls to its new value on a spring (FluidUI Stat Counter). Tabular figures keep
 * the width steady while rolling; with reduced motion the new value lands at once. The animated
 * text is aria-hidden; screen readers get the final value from a visually hidden twin.
 */
export function StatCounter({
  value,
  locale,
  decimals = 1,
  suffix = '',
  className,
  testId,
  format,
}: {
  value: number | null;
  locale: string;
  decimals?: number;
  suffix?: string;
  /** Own formatter (for example currency); overrides decimals and suffix. */
  format?: (value: number) => string;
  className?: string;
  testId?: string;
}) {
  const reduced = useReducedMotion();
  const ref = useRef<HTMLSpanElement>(null);
  // Server text, never re-rendered by React: the spring writes the DOM from here on.
  const [initial] = useState(() => formatCounter(value, locale, decimals, suffix, format));
  const settled = useRef(value);

  useSpring(
    { v: value ?? 0 },
    ({ v }) => {
      if (!ref.current) return;
      ref.current.textContent = formatCounter(
        settled.current === null ? null : v,
        locale,
        decimals,
        suffix,
        format,
      );
    },
    { ...springs.soft, immediate: reduced },
  );
  settled.current = value;

  return (
    <span
      data-testid={testId}
      data-value={value ?? ''}
      className={['tabular-nums', className].filter(Boolean).join(' ')}
    >
      <span ref={ref} aria-hidden="true">
        {initial}
      </span>
      <span className="sr-only">{formatCounter(value, locale, decimals, suffix, format)}</span>
    </span>
  );
}
