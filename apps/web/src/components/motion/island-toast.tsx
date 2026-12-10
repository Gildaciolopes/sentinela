'use client';

import { springs } from '@usefluid/motion';
import { useReducedMotion, useSpring } from '@usefluid/motion/react';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';

import { TOAST_MS, type Toast } from '@/lib/alarm-stream';

/**
 * A new alarm as an island (FluidUI Island Toast): a pill that drops in from the top edge and
 * widens as it lands. With reduced motion it simply appears. Dismisses itself after TOAST_MS.
 */
export function IslandToast({ toast, onDismiss }: { toast: Toast; onDismiss(): void }) {
  const t = useTranslations('Alarms');
  const tl = useTranslations('Live');
  const reduced = useReducedMotion();
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);
  const dismiss = useRef(onDismiss);
  useEffect(() => {
    dismiss.current = onDismiss;
  });
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => setShown(true));
    const timer = window.setTimeout(() => dismiss.current(), TOAST_MS);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, []);
  useSpring(
    { y: shown ? 0 : -72, s: shown ? 1 : 0.6 },
    ({ y, s }) => {
      if (ref.current) ref.current.style.transform = `translateY(${y}px) scaleX(${s})`;
    },
    { ...springs.bouncy, immediate: reduced },
  );
  return (
    <div
      ref={ref}
      data-testid="alarm-toast"
      data-alarm-id={toast.alarm.id}
      data-code={toast.alarm.code}
      style={reduced ? undefined : { transform: 'translateY(-72px) scaleX(0.6)' }}
      className="pointer-events-auto flex w-full max-w-md items-center justify-between gap-3 rounded-full border border-state-alarm bg-state-alarm-surface px-5 py-2 text-sm text-state-alarm shadow-sm"
    >
      <span className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className="inline-block size-2 shrink-0 rounded-full bg-state-alarm"
        />
        <span>
          {tl('newAlarm', {
            alarm: t(`code.${toast.alarm.code}`),
            device: toast.alarm.deviceName,
          })}
        </span>
      </span>
      <button type="button" onClick={onDismiss} className="font-mono text-xs underline">
        {tl('dismiss')}
      </button>
    </div>
  );
}
