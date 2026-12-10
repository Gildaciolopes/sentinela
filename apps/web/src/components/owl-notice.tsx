import type { ReactNode } from 'react';

import { Owl, type OwlMood } from '@/components/owl';

/**
 * Empty state with the watch owl. Only for states without an active alarm in view (calm: nothing
 * open; curious: nothing set up yet; surprised: not found). Server-safe.
 */
export function OwlNotice({
  mood,
  title,
  body,
  testId,
  size = 56,
  children,
}: {
  mood: OwlMood;
  title: string;
  body?: string;
  testId?: string;
  size?: number;
  children?: ReactNode;
}) {
  return (
    <div
      data-testid={testId}
      className="flex items-center gap-4 border border-border bg-card px-5 py-5 text-card-foreground"
      style={{ borderRadius: 'var(--radius)' }}
    >
      <span className="shrink-0 text-foreground">
        <Owl mood={mood} size={size} />
      </span>
      <div className="min-w-0">
        <p className="text-base font-medium">{title}</p>
        {body ? <p className="mt-1 text-sm text-muted-foreground">{body}</p> : null}
        {children}
      </div>
    </div>
  );
}
