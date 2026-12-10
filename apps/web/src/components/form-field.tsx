import type { ComponentProps, ReactNode, Ref } from 'react';

import { cn } from '@/lib/utils';

type Props = Omit<ComponentProps<'input'>, 'id'> & {
  id: string;
  label: string;
  hint?: ReactNode;
  error?: string | null;
  testId?: string;
};

/** Label + input + optional hint and error, wired with aria-describedby. */
export function FormField({ id, label, hint, error, testId, className, ...input }: Props) {
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;

  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="font-mono text-xs tracking-[0.14em] uppercase">
        {label}
      </label>
      <input
        id={id}
        data-testid={testId}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className={cn(
          'h-9 w-full rounded-md border border-input bg-card px-3 text-sm text-card-foreground outline-none placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-invalid:border-state-alarm',
          className,
        )}
        {...input}
      />
      {hint ? (
        <p id={hintId} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="text-xs text-state-alarm">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** Form-level error: announced, focusable so the form can move focus to it. */
export function FormError({
  message,
  testId,
  ref,
}: {
  message: string | null;
  testId: string;
  ref?: Ref<HTMLParagraphElement>;
}) {
  if (!message) return null;
  return (
    <p
      ref={ref}
      id={`${testId}-text`}
      role="alert"
      tabIndex={-1}
      data-testid={testId}
      className="rounded-md border border-state-alarm bg-state-alarm-surface px-3 py-2 text-sm text-state-alarm outline-none"
    >
      {message}
    </p>
  );
}
