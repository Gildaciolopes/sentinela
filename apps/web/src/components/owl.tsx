import type { ReactNode } from 'react';

import { OwlMotion } from '@/components/owl-motion';

/**
 * The approved watch owl (apps/web/design/owl-prototype.html, docs/brand.md). One outline in
 * currentColor, stroke in viewBox units so the drawn line is about 1.9 px at 24 px and grows
 * gently with size. Server-safe: the SVG is plain markup; blink and pointer follow come from the
 * small client wrapper and are off under prefers-reduced-motion.
 */
export type OwlMood = 'calm' | 'curious' | 'surprised' | 'sleepy';

export const OWL_BODY =
  'M7 3.6 L8.7 6.3 Q12 5.1 15.3 6.3 L17 3.6 Q19.6 7.2 19.6 12.6 Q19.6 20.4 12 20.4 Q4.4 20.4 4.4 12.6 Q4.4 7.2 7 3.6 Z';
export const OWL_BEAK = 'M11.1 13.9 L12 15.1 L12.9 13.9';
export const OWL_FEET = 'M10 20.4 v1.2 M14 20.4 v1.2';
/** Folded wings: start and end on the body outline. Drawn only from 40 px. */
export const OWL_WINGS = [
  'M4.41 13.2 Q7.5 14.2 8 16.8 Q8.2 18.3 6.96 19.02',
  'M19.59 13.2 Q16.5 14.2 16 16.8 Q15.8 18.3 17.04 19.02',
] as const;
export const OWL_WING_MIN_SIZE = 40;
export const OWL_VIEWBOX = '-1 -4 28 27';
const EYES = [
  { x: 9.2, y: 11 },
  { x: 14.8, y: 11 },
] as const;

const STROKE = {
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

/** Stroke width in viewBox units (the viewBox is 27 units tall). */
export function owlStrokeFor(size: number): number {
  return ((1.6 + size * 0.012) * 27) / size;
}

const r = (v: number) => Number(v.toFixed(2));

function Eyes({ mood }: { mood: OwlMood }) {
  // Curious eyes glance up toward the question mark; surprised pupils shrink.
  const base = mood === 'curious' ? { x: 0.55, y: -0.55 } : { x: 0, y: 0 };
  return (
    <>
      {EYES.map((e, i) => {
        if (mood === 'sleepy') {
          return (
            <path
              key={i}
              {...STROKE}
              d={`M${r(e.x - 2)} ${r(e.y + 0.3)} Q${e.x} ${r(e.y + 1.9)} ${r(e.x + 2)} ${r(e.y + 0.3)}`}
            />
          );
        }
        const ring = mood === 'surprised' ? 2.9 : 2.5;
        const pupil = mood === 'surprised' ? 0.7 : 1.05;
        return (
          <g key={i}>
            {mood === 'curious' && i === 1 ? (
              <path
                {...STROKE}
                d={`M${r(e.x - 2)} ${r(e.y - 3.7)} Q${r(e.x + 0.2)} ${r(e.y - 5)} ${r(e.x + 2.2)} ${r(e.y - 4)}`}
              />
            ) : null}
            <g className="lid">
              <circle {...STROKE} cx={e.x} cy={e.y} r={ring} />
              <circle
                data-pupil=""
                data-bx={r(e.x + base.x)}
                data-by={r(e.y + base.y)}
                cx={r(e.x + base.x)}
                cy={r(e.y + base.y)}
                r={pupil}
                fill="currentColor"
              />
            </g>
          </g>
        );
      })}
    </>
  );
}

/** Mood glyph in the top-right corner, drawn with the same stroke. */
function Glyph({ mood }: { mood: OwlMood }) {
  if (mood === 'curious') {
    return (
      <g className="glyph bob" data-glyph="?">
        <path
          {...STROKE}
          d="M21.3 -0.9 Q21.3 -2.9 23.3 -2.9 Q25.3 -2.9 25.3 -1 Q25.3 0.3 23.9 0.9 Q23.3 1.2 23.3 2.1"
        />
        <circle cx="23.3" cy="3.9" r="0.95" fill="currentColor" />
      </g>
    );
  }
  if (mood === 'surprised') {
    return (
      <g className="glyph pop" data-glyph="!">
        <path {...STROKE} d="M23.3 -2.8 V1.6" />
        <circle cx="23.3" cy="3.8" r="0.95" fill="currentColor" />
      </g>
    );
  }
  if (mood === 'sleepy') {
    return (
      <g className="glyph drift" data-glyph="z">
        <path {...STROKE} d="M20.6 1.4 H23 L20.6 4 H23" />
        <path {...STROKE} d="M23.8 -2.6 H25.6 L23.8 -0.6 H25.6" />
      </g>
    );
  }
  return null;
}

export function Owl({
  mood = 'calm',
  size = 48,
  followPointer = false,
  title,
  className,
}: {
  mood?: OwlMood;
  size?: number;
  followPointer?: boolean;
  /** Accessible name. Without it the owl is decorative (aria-hidden). */
  title?: string;
  className?: string;
}): ReactNode {
  const tilt = mood === 'curious' ? 'rotate(-8 12 13)' : undefined;
  return (
    <OwlMotion mood={mood} followPointer={followPointer} className={className}>
      <svg
        className="owl"
        data-testid="owl"
        data-mood={mood}
        data-size={size}
        viewBox={OWL_VIEWBOX}
        width={size}
        height={size}
        role={title ? 'img' : undefined}
        aria-label={title}
        aria-hidden={title ? undefined : true}
        style={{ strokeWidth: Number(owlStrokeFor(size).toFixed(3)) }}
      >
        <g transform={tilt}>
          <path {...STROKE} d={OWL_BODY} />
          {size >= OWL_WING_MIN_SIZE
            ? OWL_WINGS.map((d) => <path key={d} data-wing="" {...STROKE} d={d} />)
            : null}
          <Eyes mood={mood} />
          <path {...STROKE} d={OWL_BEAK} />
          <path {...STROKE} d={OWL_FEET} />
        </g>
        <Glyph mood={mood} />
      </svg>
    </OwlMotion>
  );
}
