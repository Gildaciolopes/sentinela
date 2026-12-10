'use client';

import dynamic from 'next/dynamic';
import { useTranslations } from 'next-intl';
import {
  Component,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from 'react';

import { DeviceDrawing } from '@/components/site/device-drawing';
import type { SceneState } from '@/components/site/device-canvas';
import { buttonVariants } from '@/components/ui/button';
import { decideDeviceMode, readCapabilities } from '@/lib/device-capabilities';
import { PART_IDS, storyState } from '@/lib/exploded';
import { cn } from '@/lib/utils';

// Loaded only after first paint and only in 3D mode: three.js never touches the first load.
const DeviceCanvas = dynamic(() => import('@/components/site/device-canvas'), { ssr: false });

type Mode = 'auto' | 'static' | '3d';

class CanvasBoundary extends Component<
  { onError: () => void; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    this.props.onError();
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Run `fn` once the page has painted and the browser is idle, never during the first load. */
function afterFirstPaint(fn: () => void): () => void {
  let cancelled = false;
  let idle = 0;
  let timer = 0;
  const run = () => {
    if (cancelled) return;
    if (typeof window.requestIdleCallback === 'function') {
      idle = window.requestIdleCallback(() => !cancelled && fn(), { timeout: 2000 });
    } else {
      timer = window.setTimeout(fn, 300);
    }
  };
  if (document.readyState === 'complete') run();
  else window.addEventListener('load', run, { once: true });
  return () => {
    cancelled = true;
    window.removeEventListener('load', run);
    if (idle) window.cancelIdleCallback(idle);
    if (timer) window.clearTimeout(timer);
  };
}

export function HeroStory() {
  const t = useTranslations('Landing');
  const [mode, setMode] = useState<Mode>('auto');
  const [canvasOn, setCanvasOn] = useState(false);
  const [ready, setReady] = useState(false);
  const [running, setRunning] = useState(true);
  const [active, setActive] = useState(-1);

  const rootRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLElement>(null);
  const blockRefs = useRef<(HTMLLIElement | null)[]>([]);
  const scene = useRef<SceneState>({ explosion: 0 });

  // 1. Decide 3D or static from what the browser reports.
  useEffect(() => {
    const decide = () => setMode(decideDeviceMode(readCapabilities()).mode);
    decide();
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    query.addEventListener('change', decide);
    return () => query.removeEventListener('change', decide);
  }, []);

  // 2. Load the canvas chunk after first paint, only in 3D mode.
  useEffect(() => {
    if (mode !== '3d') {
      setCanvasOn(false);
      setReady(false);
      return;
    }
    return afterFirstPaint(() => setCanvasOn(true));
  }, [mode]);

  // 3. Scroll drives the exploded view; the render loop pauses off screen.
  useEffect(() => {
    if (mode !== '3d') return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const blocks = blockRefs.current.flatMap((el) => {
        if (!el) return [];
        const r = el.getBoundingClientRect();
        return [{ top: r.top, height: r.height }];
      });
      const vh = window.innerHeight;
      const stageBottom = stageRef.current?.getBoundingClientRect().bottom ?? 0;
      const desktop = window.matchMedia('(min-width: 1024px)').matches;
      const line = desktop ? vh * 0.5 : stageBottom + (vh - stageBottom) / 2;
      const next = storyState(line, blocks);
      scene.current.explosion = next.explosion;
      setActive(next.active);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    const observer = new IntersectionObserver(
      ([entry]) => setRunning(entry?.isIntersecting ?? true),
      {
        rootMargin: '200px 0px',
      },
    );
    if (rootRef.current) observer.observe(rootRef.current);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      observer.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [mode]);

  const showDrawing = mode !== '3d' || !ready;
  const label = active >= 0 ? PART_IDS[active] : undefined;

  return (
    <section
      ref={rootRef}
      id="top"
      aria-labelledby="hero-title"
      data-testid="hero-story"
      data-mode={mode}
      data-ready={ready ? 'true' : 'false'}
      className="story spec-grid relative"
    >
      <div className="mx-auto w-full max-w-6xl gap-x-12 gutter lg:grid lg:grid-cols-2">
        <figure
          ref={stageRef}
          data-testid="device-stage"
          className="story-stage z-10 flex flex-col border-b border-border bg-background lg:col-start-2 lg:row-start-1 lg:self-start lg:border lg:bg-muted"
        >
          <div className="relative min-h-0 flex-1 overflow-hidden">
            <DeviceDrawing
              label={t('device.fallbackLabel')}
              className={cn(
                'absolute inset-0 size-full p-3 text-foreground transition-opacity duration-300',
                showDrawing ? 'opacity-100' : 'pointer-events-none opacity-0',
              )}
            />
            {canvasOn ? (
              <CanvasBoundary onError={() => setMode('static')}>
                <Suspense fallback={null}>
                  <DeviceCanvas
                    state={scene}
                    running={running}
                    onReady={() => setReady(true)}
                    onError={() => setMode('static')}
                  />
                </Suspense>
              </CanvasBoundary>
            ) : null}
            {mode === '3d' && canvasOn && !ready ? (
              <p role="status" className="sr-only">
                {t('device.loading')}
              </p>
            ) : null}
            {mode === '3d' && ready ? (
              <p className="pointer-events-none absolute right-3 bottom-3 left-3 flex items-end justify-between font-mono text-xs tracking-wide text-muted-foreground">
                <span
                  data-testid="device-label"
                  className={`bg-background/80 px-2 py-1 text-foreground ${label ? '' : 'invisible'}`}
                  aria-hidden="true"
                >
                  {label
                    ? `${String(active + 1).padStart(2, '0')} / 06 · ${t(`device.parts.${label}.name`)}`
                    : ' '}
                </span>
                {active === -1 ? <span aria-hidden="true">{t('device.scrollHint')}</span> : null}
              </p>
            ) : null}
          </div>
          <figcaption
            data-testid="device-caption"
            className="border-t border-border px-3 py-2 font-mono text-xs text-muted-foreground"
          >
            {t('device.caption')}
          </figcaption>
        </figure>

        <div className="lg:col-start-1 lg:row-start-1">
          <div className="story-hero flex flex-col justify-center py-10 lg:py-16">
            <p className="flex items-center gap-2 font-mono text-xs tracking-[0.14em] text-muted-foreground uppercase">
              <span aria-hidden="true" className="size-2 rounded-full bg-state-warning" />
              {t('hero.eyebrow')}
            </p>
            <h1
              id="hero-title"
              className="mt-4 text-3xl font-semibold tracking-tight text-balance sm:text-5xl lg:text-6xl"
            >
              {t('hero.title')}
            </h1>
            <p className="mt-5 max-w-xl text-base text-muted-foreground sm:text-lg">
              {t('hero.lead')}
            </p>
            <div className="mt-7 flex flex-wrap gap-3">
              <a href="#waitlist" className={cn(buttonVariants({ size: 'lg' }))}>
                {t('hero.ctaPrimary')}
              </a>
              <a
                href="#calculator"
                className={cn(buttonVariants({ variant: 'outline', size: 'lg' }))}
              >
                {t('hero.ctaSecondary')}
              </a>
            </div>
            <p className="mt-6 max-w-xl border-l-2 border-state-warning pl-3 text-sm text-muted-foreground">
              {t('hero.status')}
            </p>
          </div>

          <h2 className="sr-only">{t('device.partsTitle')}</h2>
          <ol data-testid="device-parts" className="pb-6 lg:pb-16">
            {PART_IDS.map((id, i) => (
              <li
                key={id}
                ref={(el) => {
                  blockRefs.current[i] = el;
                }}
                data-testid={`part-${id}`}
                data-active={active === i ? 'true' : 'false'}
                aria-current={active === i ? 'step' : undefined}
                className="story-part flex items-start"
              >
                <div
                  className={cn(
                    'w-full border-l-2 py-3 pl-4 transition-colors',
                    active === i ? 'border-foreground' : 'border-border',
                  )}
                >
                  <p className="font-mono text-xs tracking-[0.14em] text-muted-foreground">
                    {String(i + 1).padStart(2, '0')} / 06
                  </p>
                  <h3 className="mt-1 text-lg font-medium">{t(`device.parts.${id}.name`)}</h3>
                  <p className="mt-1 max-w-md text-sm text-muted-foreground">
                    {t(`device.parts.${id}.text`)}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
