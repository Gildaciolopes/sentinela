'use client';

import type { AlarmStreamEvent } from '@sentinela/schemas';
import { springs } from '@usefluid/motion';
import { useReducedMotion, useSpring } from '@usefluid/motion/react';
import { useTranslations } from 'next-intl';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import {
  applyCountEvent,
  dismissToast,
  emptyCounts,
  parseStreamEvent,
  pushToast,
  toastFor,
  TOAST_MS,
  type CountState,
  type Toast,
} from '@/lib/alarm-stream';
import { cn } from '@/lib/utils';

const STREAM_URL = '/api/alarms/stream';
const HINT_AFTER_MS = 10_000;
const BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];

type Listener = (event: AlarmStreamEvent) => void;
type Ctx = { subscribe(listener: Listener): () => void; counts: CountState };
const StreamContext = createContext<Ctx | null>(null);

/** Calls `listener` for every valid stream event; no-op outside a provider. */
export function useAlarmEvents(listener: Listener) {
  const ctx = useContext(StreamContext);
  const ref = useRef(listener);
  useEffect(() => {
    ref.current = listener;
  });
  const subscribe = ctx?.subscribe;
  useEffect(() => subscribe?.((e) => ref.current(e)), [subscribe]);
}

/** Open-alarm count for a site: the server-rendered one plus what the stream changed since. */
export function useLiveOpenCount(siteId: string, initial: number): number {
  const ctx = useContext(StreamContext);
  return Math.max(0, initial + (ctx?.counts.delta[siteId] ?? 0));
}

/**
 * One EventSource for the page. EventSource reconnects by itself; when the browser gives up
 * (readyState CLOSED, e.g. after a non-200) we reopen with backoff. `siteId` limits toasts to
 * one site; without it every site announces.
 */
export function AlarmStreamProvider({
  siteId,
  children,
}: {
  siteId?: string;
  children: ReactNode;
}) {
  const t = useTranslations('Live');
  const listeners = useRef(new Set<Listener>());
  const [state, setState] = useState<'connected' | 'reconnecting'>('connected');
  const [hint, setHint] = useState(false);
  const [counts, setCounts] = useState<CountState>(emptyCounts);
  const [toasts, setToasts] = useState<Toast[]>([]);

  useEffect(() => {
    let source: EventSource | null = null;
    let retry: number | undefined;
    let attempt = 0;
    let stopped = false;

    const open = () => {
      const es = new EventSource(STREAM_URL);
      source = es;
      es.onopen = () => {
        attempt = 0;
        setState('connected');
      };
      es.addEventListener('alarm', (message) => {
        const event = parseStreamEvent((message as MessageEvent<string>).data);
        if (!event) return;
        setState('connected');
        setCounts((c) => applyCountEvent(c, event));
        const toast = toastFor(event);
        if (toast && (!siteId || event.alarm.siteId === siteId)) {
          setToasts((q) => pushToast(q, toast));
        }
        for (const l of listeners.current) l(event);
      });
      es.onerror = () => {
        setState('reconnecting');
        if (es.readyState === EventSource.CLOSED && !stopped) {
          es.close();
          retry = window.setTimeout(open, BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]);
        }
      };
    };
    open();
    return () => {
      stopped = true;
      window.clearTimeout(retry);
      source?.close();
    };
  }, [siteId]);

  // The "reconnecting" hint only shows after 10 s of trouble, so a blip stays quiet.
  useEffect(() => {
    if (state === 'connected') {
      setHint(false);
      return;
    }
    const id = window.setTimeout(() => setHint(true), HINT_AFTER_MS);
    return () => window.clearTimeout(id);
  }, [state]);

  const subscribe = useCallback((l: Listener) => {
    listeners.current.add(l);
    return () => {
      listeners.current.delete(l);
    };
  }, []);
  const value = useMemo<Ctx>(() => ({ subscribe, counts }), [subscribe, counts]);

  return (
    <StreamContext.Provider value={value}>
      <p
        data-testid="live-status"
        data-state={state}
        className="flex items-center gap-2 font-mono text-xs text-muted-foreground"
      >
        <span
          aria-hidden="true"
          className={cn(
            'inline-block size-2 rounded-full',
            state === 'connected' ? 'bg-state-ok' : 'bg-state-warning',
          )}
        />
        <span>
          {state === 'connected' ? t('connected') : hint ? t('reconnecting') : t('connecting')}
        </span>
      </p>
      {children}
      <div
        aria-live="assertive"
        aria-atomic="false"
        className="pointer-events-none fixed inset-x-0 top-3 z-50 flex flex-col items-center gap-2 px-4"
      >
        {toasts.map((toast) => (
          <ToastItem
            key={toast.id}
            toast={toast}
            onDismiss={() => setToasts((q) => dismissToast(q, toast.id))}
          />
        ))}
      </div>
    </StreamContext.Provider>
  );
}

/** Drops in from the top with a FluidUI spring; with reduced motion it just appears. */
function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss(): void }) {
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
    { y: shown ? 0 : -72 },
    ({ y }) => {
      if (ref.current) ref.current.style.transform = `translateY(${y}px)`;
    },
    { ...springs.bouncy, immediate: reduced },
  );
  return (
    <div
      ref={ref}
      data-testid="alarm-toast"
      data-alarm-id={toast.alarm.id}
      data-code={toast.alarm.code}
      style={reduced ? undefined : { transform: 'translateY(-72px)' }}
      className="pointer-events-auto flex w-full max-w-md items-center justify-between gap-3 rounded-full border border-state-alarm bg-state-alarm-surface px-5 py-2 text-sm text-state-alarm shadow-sm"
    >
      <span>
        {tl('newAlarm', { alarm: t(`code.${toast.alarm.code}`), device: toast.alarm.deviceName })}
      </span>
      <button type="button" onClick={onDismiss} className="font-mono text-xs underline">
        {tl('dismiss')}
      </button>
    </div>
  );
}
