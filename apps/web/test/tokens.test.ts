import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(path.resolve(import.meta.dirname, '../src/app/globals.css'), 'utf8');

type Tokens = Record<string, string>;

/** Declarations of the first top-level block whose selector is exactly `selector`. */
function block(selector: string): Tokens {
  const match = new RegExp(`(?:^|\\n)${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match?.[1]) throw new Error(`block ${selector} not found in globals.css`);
  const tokens: Tokens = {};
  for (const m of match[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) tokens[m[1]!] = m[2]!.trim();
  return tokens;
}

const themes = { light: block(':root'), dark: block('.dark') } as const;

type Rgb = [number, number, number];

/** OKLCH string -> linear-light sRGB (clamped to the gamut). */
function oklchToLinear(value: string): Rgb {
  const m = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(value);
  if (!m) throw new Error(`not an oklch() value: ${value}`);
  const [L, C, H] = [Number(m[1]), Number(m[2]), (Number(m[3]) * Math.PI) / 180];
  const a = C * Math.cos(H);
  const b = C * Math.sin(H);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb: Rgb = [
    4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s,
  ];
  return rgb.map((c) => Math.min(1, Math.max(0, c))) as Rgb;
}

function luminance(value: string): number {
  const [r, g, b] = oklchToLinear(value);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const states = ['ok', 'warning', 'alarm'] as const;

/**
 * [foreground token, background token, minimum ratio].
 * - 4.5:1 (AA text) for every text pair, including each state colour used as text on its own
 *   surface and on the page background (the status panel prints state names in these colours).
 * - 3:1 would be enough for pure UI shapes (dots, borders) but the same tokens serve both uses, so
 *   the stricter text bound applies.
 */
const pairs: [string, string, number][] = [
  ['foreground', 'background', 4.5],
  ['card-foreground', 'card', 4.5],
  ['muted-foreground', 'background', 4.5],
  ['muted-foreground', 'muted', 4.5],
  ['primary-foreground', 'primary', 4.5],
  ['accent-foreground', 'accent', 4.5],
  ...states.flatMap((s): [string, string, number][] => [
    [`state-${s}-foreground`, `state-${s}`, 4.5],
    [`state-${s}`, `state-${s}-surface`, 4.5],
    [`state-${s}`, 'background', 4.5],
    [`state-${s}`, 'card', 4.5],
  ]),
  // Focus ring is a UI component: 3:1 against the page.
  ['ring', 'background', 3],
];

describe('design tokens', () => {
  it('define the identical token set in light and dark', () => {
    expect(Object.keys(themes.dark).sort()).toEqual(Object.keys(themes.light).sort());
  });

  it('define every required token', () => {
    const required = [
      'background',
      'foreground',
      'card',
      'card-foreground',
      'muted',
      'muted-foreground',
      'border',
      'input',
      'ring',
      'primary',
      'primary-foreground',
      'accent',
      'accent-foreground',
      'radius',
      ...states.flatMap((s) => [`state-${s}`, `state-${s}-foreground`, `state-${s}-surface`]),
    ];
    for (const theme of Object.values(themes)) {
      for (const name of required) expect(theme[`--${name}`], name).toBeDefined();
    }
  });

  it.each(Object.entries(themes))('%s theme meets WCAG AA contrast', (_name, tokens) => {
    for (const [fg, bg, min] of pairs) {
      const ratio = contrast(tokens[`--${fg}`]!, tokens[`--${bg}`]!);
      expect(ratio, `${fg} on ${bg} = ${ratio.toFixed(2)}:1 (min ${min})`).toBeGreaterThanOrEqual(
        min,
      );
    }
  });

  it('keeps corners square or slightly rounded (radius <= 6px)', () => {
    for (const tokens of Object.values(themes)) {
      const rem = Number.parseFloat(tokens['--radius']!);
      expect(rem * 16).toBeLessThanOrEqual(6);
    }
  });
});
