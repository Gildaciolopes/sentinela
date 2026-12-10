'use client';

import { CONSENT_VERSION, HONEYPOT_FIELD } from '@sentinela/schemas';
import { useLocale, useTranslations } from 'next-intl';
import NextLink from 'next/link';
import { useId, type ComponentProps } from 'react';

import type { Locale } from '@/i18n/routing';
import type { FieldError } from '@/lib/lead-forms';
import { sitePath } from '@/lib/site-seo';
import { cn } from '@/lib/utils';

/** Translated message for a field error code; undefined when there is none. */
export function useFieldError() {
  const t = useTranslations('Forms.errors');
  return (code?: FieldError) => (code ? t(code) : null);
}

/**
 * Bot trap: a field real visitors never see or fill. Visually hidden, out of the tab order and
 * hidden from assistive technology, with autocomplete off so browsers do not fill it. The name
 * (`fax_only`) is not one that autofill or password managers target, unlike `website` or `url`.
 */
export function Honeypot({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div
      aria-hidden="true"
      data-testid="honeypot"
      className="pointer-events-none absolute -left-[9999px] size-px overflow-hidden opacity-0"
    >
      <label htmlFor={id}>Leave this field empty</label>
      <input
        id={id}
        type="text"
        name={HONEYPOT_FIELD}
        tabIndex={-1}
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

export function ConsentField({
  checked,
  onChange,
  error,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  error?: string | null;
}) {
  const t = useTranslations('Forms');
  const locale = useLocale() as Locale;
  const id = useId();
  const errorId = `${id}-error`;
  return (
    <div className="grid gap-1.5" data-consent-version={CONSENT_VERSION}>
      <div className="flex items-start gap-3">
        <input
          id={id}
          type="checkbox"
          name="consent"
          data-testid="consent"
          checked={checked}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(e) => onChange(e.target.checked)}
          className="mt-0.5 size-5 shrink-0 accent-[var(--primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        />
        <label htmlFor={id} className="text-sm text-muted-foreground">
          {t('consent')}{' '}
          <NextLink
            href={sitePath('privacy', locale)}
            target="_blank"
            rel="noopener"
            className="text-foreground underline underline-offset-4"
          >
            {t('consentLink')}
          </NextLink>
        </label>
      </div>
      {error ? (
        <p id={errorId} className="text-xs text-state-alarm">
          {error}
        </p>
      ) : null}
    </div>
  );
}

const LABEL = 'font-mono text-xs tracking-[0.14em] uppercase';
const CONTROL =
  'w-full rounded-md border border-input bg-card px-3 text-sm text-card-foreground outline-none placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-invalid:border-state-alarm';

export function SelectField({
  id,
  label,
  error,
  testId,
  children,
  ...select
}: Omit<ComponentProps<'select'>, 'id'> & {
  id: string;
  label: string;
  error?: string | null;
  testId?: string;
}) {
  const errorId = error ? `${id}-error` : undefined;
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className={LABEL}>
        {label}
      </label>
      <select
        id={id}
        data-testid={testId}
        aria-invalid={error ? true : undefined}
        aria-describedby={errorId}
        className={cn(CONTROL, 'h-10')}
        {...select}
      >
        {children}
      </select>
      {error ? (
        <p id={errorId} className="text-xs text-state-alarm">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function TextareaField({
  id,
  label,
  hint,
  error,
  testId,
  ...area
}: Omit<ComponentProps<'textarea'>, 'id'> & {
  id: string;
  label: string;
  hint?: string;
  error?: string | null;
  testId?: string;
}) {
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className={LABEL}>
        {label}
      </label>
      <textarea
        id={id}
        data-testid={testId}
        rows={5}
        aria-invalid={error ? true : undefined}
        aria-describedby={[hintId, errorId].filter(Boolean).join(' ') || undefined}
        className={cn(CONTROL, 'min-h-28 py-2')}
        {...area}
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
