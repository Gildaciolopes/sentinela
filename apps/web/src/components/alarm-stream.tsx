'use client';

import type { AlarmStreamEvent } from '@sentinela/schemas';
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

import { IslandToast } from '@/components/motion/island-toast';

import {
  applyCountEvent,
  backoffDelay,
  decideAfterError,
  dismissToast,
  emptyCounts,
  parseStreamEvent,
  pushToast,
  shouldResync,
  toastFor,
  type CountState,
  type Toast,
} from '@/lib/alarm-stream';
import { Link, useRouter } from '@/i18n/navigation';
import { cn } from '@/lib/utils';

const STREAM_URL = '/api/alarms/stream';
const ME_URL = '/api/me';
const HINT_AFTER_MS = 10_000;

type Listener = (event: AlarmStreamEvent) => void;
type StreamState = 'connected' | 'reconnecting' | 'signed-out';
type Ctx = {
  subscribe(listener: Listener): () => void;
  counts: CountState;
  state: StreamState;
  hint: boolean;
  resetCounts(): void;
};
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
 * Restarts the per-site live deltas when a server-rendered page that shows counts mounts: the
 * provider outlives page navigations, the server numbers already include earlier events.
 */
export function ResetLiveCounts() {
  const reset = useContext(StreamContext)?.resetCounts;
  useEffect(() => reset?.(), [reset]);
  return null;
}

/** The stream's connection state, shown once in the dashboard layout. */
export function LiveStatus() {
  const t = useTranslations('Live');
  const ctx = useContext(StreamContext);
  if (!ctx) return null;
  const { state, hint } = ctx;
  return (
    <p
      data-testid="live-status"
      data-state={state}
      className="flex items-center gap-2 font-mono text-xs text-muted-foreground"
    >
      <span
        aria-hidden="true"
        className={cn(
          'inline-block size-2 rounded-full',
          state === 'connected'
            ? 'bg-state-ok'
            : state === 'signed-out'
              ? 'bg-state-alarm'
              : 'bg-state-warning',
        )}
      />
      <span>
        {state === 'connected'
          ? t('connected')
          : state === 'signed-out'
            ? t('signedOut')
            : hint
              ? t('reconnecting')
              : t('connecting')}
      </span>
      {state === 'signed-out' ? (
        <Link href="/login" data-testid="live-signin" className="underline">
          {t('signIn')}
        </Link>
      ) : null}
    </p>
  );
}

/**
 * One EventSource for the dashboard. EventSource reconnects by itself; when the browser gives up
 * (readyState CLOSED, e.g. after a non-200) `/api/me` says why: 401 shows the signed-out state, 403
 * stops, anything else reopens with backoff. Every open after the first refreshes the page data. `siteId` limits toasts to
 * one site; without it every site announces.
 */
export function AlarmStreamProvider({
  siteId,
  children,
}: {
  siteId?: string;
  children: ReactNode;
}) {
  const listeners = useRef(new Set<Listener>());
  const router = useRouter();
  const [state, setState] = useState<StreamState>('connected');
  const [hint, setHint] = useState(false);
  const [counts, setCounts] = useState<CountState>(emptyCounts);
  const [toasts, setToasts] = useState<Toast[]>([]);

  useEffect(() => {
    let source: EventSource | null = null;
    let retry: number | undefined;
    let attempt = 0;
    let opens = 0;
    let stopped = false;

    // The stream gave up (non-200 or closed by the server). Ask `/api/me` why before retrying.
    const failed = async () => {
      const meStatus = await fetch(ME_URL, { credentials: 'same-origin', cache: 'no-store' }).then(
        (r) => r.status,
        () => null,
      );
      if (stopped) return;
      const decision = decideAfterError(meStatus);
      if (decision === 'signed-out') {
        setState('signed-out');
        return;
      }
      if (decision === 'stop') return;
      retry = window.setTimeout(open, backoffDelay(attempt++));
    };

    const open = () => {
      const es = new EventSource(STREAM_URL);
      source = es;
      es.onopen = () => {
        attempt = 0;
        setState('connected');
        // Events sent while the stream was down are gone: re-read the server-rendered lists and
        // counts (the counters restart from the fresh server numbers).
        if (shouldResync(opens++)) {
          setCounts(emptyCounts);
          router.refresh();
        }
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
      // The server ends a stream on purpose (lifetime cap, session or scope change): reconnect
      // right away, which authenticates again.
      es.addEventListener('end', () => {
        es.close();
        if (!stopped) open();
      });
      es.onerror = () => {
        setState('reconnecting');
        if (es.readyState === EventSource.CLOSED && !stopped) {
          es.close();
          void failed();
        }
      };
    };
    open();
    return () => {
      stopped = true;
      window.clearTimeout(retry);
      source?.close();
    };
  }, [siteId, router]);

  // The "reconnecting" hint only shows after 10 s of trouble, so a blip stays quiet.
  useEffect(() => {
    if (state !== 'reconnecting') {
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
  const resetCounts = useCallback(() => setCounts(emptyCounts), []);
  const value = useMemo<Ctx>(
    () => ({ subscribe, counts, state, hint, resetCounts }),
    [subscribe, counts, state, hint, resetCounts],
  );

  return (
    <StreamContext.Provider value={value}>
      {children}
      <div
        aria-live="assertive"
        aria-atomic="false"
        className="pointer-events-none fixed inset-x-0 top-3 z-50 flex flex-col items-center gap-2 px-4"
      >
        {toasts.map((toast) => (
          <IslandToast
            key={toast.id}
            toast={toast}
            onDismiss={() => setToasts((q) => dismissToast(q, toast.id))}
          />
        ))}
      </div>
    </StreamContext.Provider>
  );
}
