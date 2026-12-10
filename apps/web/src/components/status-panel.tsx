'use client';

import {
  SERVICE_NAMES,
  WebStatusSchema,
  type ServiceName,
  type WebStatus,
} from '@sentinela/schemas';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useSpring } from '@usefluid/motion/react';

import { cn } from '@/lib/utils';

const POLL_MS = 5000;

type Snapshot = { phase: 'loading' } | { phase: 'ready'; status: WebStatus };
type Overall = 'ok' | 'degraded' | 'loading' | 'unreachable';
type ServiceState = 'up' | 'down' | 'unknown';

function overallOf(snapshot: Snapshot): Overall {
  if (snapshot.phase === 'loading') return 'loading';
  if (!snapshot.status.reachable) return 'unreachable';
  return snapshot.status.system.status;
}

const OVERALL_TONE: Record<Overall, string> = {
  ok: 'text-state-ok',
  degraded: 'text-state-alarm',
  loading: 'text-muted-foreground',
  unreachable: 'text-state-alarm',
};

const SERVICE_TONE: Record<ServiceState, string> = {
  up: 'text-state-ok',
  down: 'text-state-alarm',
  unknown: 'text-muted-foreground',
};

const SERVICE_DOT: Record<ServiceState, string> = {
  up: 'bg-state-ok',
  down: 'bg-state-alarm',
  unknown: 'bg-muted-foreground/50',
};

/** A latency reading that rolls to its new value with a FluidUI spring. */
function Latency({ value }: { value: number | null }) {
  const ref = useRef<HTMLSpanElement>(null);
  useSpring({ ms: value ?? 0 }, ({ ms }) => {
    if (ref.current && value !== null) ref.current.textContent = String(Math.round(ms));
  });
  // The span mounts after the spring may already be at rest (no frame to write), so seed it.
  useEffect(() => {
    if (ref.current && value !== null && ref.current.textContent === '') {
      ref.current.textContent = String(Math.round(value));
    }
  }, [value]);
  if (value === null) return <span className="text-muted-foreground">--</span>;
  return (
    <>
      {/* The spring writes the number; React renders no children so the two never fight. */}
      <span ref={ref} className="tabular-nums" />
      <span className="ml-1 text-muted-foreground">ms</span>
    </>
  );
}

export function StatusPanel() {
  const t = useTranslations('Status');
  const [snapshot, setSnapshot] = useState<Snapshot>({ phase: 'loading' });

  useEffect(() => {
    let active = true;
    async function poll() {
      let status: WebStatus = { reachable: false };
      try {
        const response = await fetch('/api/status', { cache: 'no-store' });
        const parsed = WebStatusSchema.safeParse(await response.json());
        if (parsed.success) status = parsed.data;
      } catch {
        // stays unreachable
      }
      if (active) setSnapshot({ phase: 'ready', status });
    }
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  const overall = overallOf(snapshot);
  const system =
    snapshot.phase === 'ready' && snapshot.status.reachable ? snapshot.status.system : null;

  const rows = SERVICE_NAMES.map((name: ServiceName) => {
    const service = system?.services.find((s) => s.name === name);
    const state: ServiceState = service ? service.state : 'unknown';
    return { name, state, latencyMs: service?.latencyMs ?? null };
  });

  const overallLatency =
    system && system.status === 'ok'
      ? Math.max(...system.services.map((s) => s.latencyMs ?? 0))
      : null;

  return (
    <section
      aria-labelledby="status-title"
      className="border border-border bg-card text-card-foreground"
      style={{ borderRadius: 'var(--radius)' }}
    >
      <header className="flex items-center justify-between border-b border-border px-5 py-3">
        <h2 id="status-title" className="font-mono text-xs tracking-[0.18em] uppercase">
          {t('title')}
        </h2>
        {system ? (
          <p className="font-mono text-xs text-muted-foreground">
            {t('version')} {system.version}
          </p>
        ) : null}
      </header>

      <div
        data-testid="status-overall"
        data-state={overall}
        className="grid items-end gap-x-6 gap-y-2 border-b border-border px-5 py-6 sm:grid-cols-[1fr_auto]"
      >
        {/* Only the state is announced; latency changes on every poll and would be noise. */}
        <div aria-live="polite" aria-atomic="true">
          <p className="font-mono text-xs tracking-[0.18em] text-muted-foreground uppercase">
            {t('overall')}
          </p>
          <p
            className={cn(
              'mt-2 font-dot text-5xl leading-none font-bold tracking-wide uppercase sm:text-6xl',
              OVERALL_TONE[overall],
            )}
          >
            {t(`state.${overall}`)}
          </p>
          <p className="mt-3 text-sm text-muted-foreground">{t(`stateLong.${overall}`)}</p>
        </div>
        <div className="font-mono text-sm sm:text-right">
          <p className="text-xs tracking-[0.18em] text-muted-foreground uppercase">
            {t('latency')}
          </p>
          <p className="mt-1 text-lg">
            <Latency value={overallLatency} />
          </p>
        </div>
      </div>

      <h3 className="sr-only">{t('services')}</h3>
      <ul className="divide-y divide-border">
        {rows.map((row) => (
          <li
            key={row.name}
            data-testid={`service-${row.name}`}
            data-state={row.state}
            className="grid grid-cols-[auto_1fr_auto] items-center gap-x-4 px-5 py-3"
          >
            <span aria-hidden className={cn('size-2 rounded-[1px]', SERVICE_DOT[row.state])} />
            <div className="min-w-0">
              <p className="text-sm">{t(`service.${row.name}`)}</p>
              <p className="font-mono text-xs text-muted-foreground">{row.name}</p>
            </div>
            <div className="text-right font-mono text-sm">
              <p className={cn('text-xs tracking-[0.12em] uppercase', SERVICE_TONE[row.state])}>
                {t(`serviceState.${row.state}`)}
              </p>
              <p>
                <Latency value={row.latencyMs} />
              </p>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
