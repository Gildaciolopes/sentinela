import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

/** Instrument-style panel: 1px rule, monospace title bar (docs/brand.md). */
export function Panel({
  title,
  aside,
  children,
  className,
  testId,
  titleId,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  testId?: string;
  titleId: string;
}) {
  return (
    <section
      aria-labelledby={titleId}
      data-testid={testId}
      className={cn('border border-border bg-card text-card-foreground', className)}
      style={{ borderRadius: 'var(--radius)' }}
    >
      <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
        <h2 id={titleId} className="font-mono text-xs tracking-[0.18em] uppercase">
          {title}
        </h2>
        {aside}
      </header>
      {children}
    </section>
  );
}
