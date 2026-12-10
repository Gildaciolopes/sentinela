'use client';

import { useReducedMotion } from '@usefluid/motion/react';
import { useEffect, useRef, type ReactNode } from 'react';

/** Max pupil travel in viewBox units (prototype: 0.9). */
const MAX_LOOK = 0.9;

/**
 * Client-only life for the owl SVG it wraps: a blink every 3 to 6 s and, when asked, pupils that
 * follow the pointer. Both are off under prefers-reduced-motion. Renders a plain span on the server.
 */
export function OwlMotion({
  mood,
  followPointer,
  className,
  children,
}: {
  mood: string;
  followPointer: boolean;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const reduced = useReducedMotion();

  useEffect(() => {
    if (reduced) return;
    let timer: number | undefined;
    const schedule = () => {
      timer = window.setTimeout(
        () => {
          const svg = ref.current?.querySelector('svg');
          if (svg && mood !== 'sleepy') {
            svg.classList.remove('blink');
            void svg.getBoundingClientRect(); // restart the animation
            svg.classList.add('blink');
          }
          schedule();
        },
        3000 + Math.random() * 3000,
      );
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [reduced, mood]);

  useEffect(() => {
    if (reduced || !followPointer) return;
    const onMove = (event: PointerEvent) => {
      const host = ref.current;
      if (!host) return;
      const box = host.getBoundingClientRect();
      const dx = event.clientX - (box.left + box.width / 2);
      const dy = event.clientY - (box.top + box.height / 2);
      const len = Math.hypot(dx, dy) || 1;
      const k = Math.min(1, len / 300) * MAX_LOOK;
      const lx = (dx / len) * k;
      const ly = (dy / len) * k;
      for (const pupil of host.querySelectorAll<SVGCircleElement>('[data-pupil]')) {
        pupil.setAttribute('cx', String(Number(pupil.dataset.bx) + lx));
        pupil.setAttribute('cy', String(Number(pupil.dataset.by) + ly));
      }
    };
    window.addEventListener('pointermove', onMove);
    return () => window.removeEventListener('pointermove', onMove);
  }, [reduced, followPointer]);

  return (
    <span ref={ref} className={className ?? 'inline-flex'}>
      {children}
    </span>
  );
}
