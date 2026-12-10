import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spring = vi.hoisted(() => ({
  reduced: false,
  calls: [] as { target: Record<string, number>; config: { immediate?: boolean } }[],
}));

vi.mock('@usefluid/motion/react', () => ({
  useReducedMotion: () => spring.reduced,
  useSpring: (target: Record<string, number>, _apply: unknown, config: { immediate?: boolean }) => {
    spring.calls.push({ target, config });
  },
}));

import { formatCounter, StatCounter } from '@/components/motion/stat-counter';

const render = (value: number | null) =>
  renderToStaticMarkup(
    createElement(StatCounter, { value, locale: 'pt-BR', suffix: ' °C', testId: 'reading' }),
  );

beforeEach(() => {
  spring.reduced = false;
  spring.calls = [];
});

describe('StatCounter', () => {
  it('formats with fixed decimals in the visitor locale', () => {
    expect(formatCounter(4.2, 'pt-BR', 1, ' °C')).toBe('4,2 °C');
    expect(formatCounter(4.2, 'en', 1, ' °C')).toBe('4.2 °C');
    expect(formatCounter(-18, 'en', 1, ' °C')).toBe('-18.0 °C');
    expect(formatCounter(null, 'en', 1, ' °C')).toBe('—');
  });

  it('renders the final value on the server, with tabular figures and a screen-reader twin', () => {
    const html = render(4.2);
    expect(html).toContain('tabular-nums');
    expect(html).toContain('data-value="4.2"');
    expect(html).toContain('aria-hidden="true">4,2 °C</span>');
    expect(html).toContain('class="sr-only">4,2 °C</span>');
  });

  it('shows a dash without a reading', () => {
    expect(render(null)).toContain('—');
  });

  it('rolls on a spring toward the new value', () => {
    render(7.5);
    expect(spring.calls).toHaveLength(1);
    expect(spring.calls[0]!.target).toEqual({ v: 7.5 });
    expect(spring.calls[0]!.config.immediate).toBe(false);
  });

  it('lands instantly under reduced motion', () => {
    spring.reduced = true;
    render(7.5);
    expect(spring.calls[0]!.config.immediate).toBe(true);
  });
});
