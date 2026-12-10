'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useId, useRef, useState, type FormEvent } from 'react';

import { FormError, FormField } from '@/components/form-field';
import { ConsentField, Honeypot, TextareaField, useFieldError } from '@/components/site/lead-parts';
import { Button } from '@/components/ui/button';
import {
  CONTACT_FIELDS,
  submitLead,
  validateContact,
  type ContactField,
  type ContactValues,
  type FieldErrors,
} from '@/lib/lead-forms';

const EMPTY: ContactValues = { name: '', email: '', message: '', consent: false, fax_only: '' };

type Phase = 'idle' | 'sending' | 'success';

export function ContactForm() {
  const t = useTranslations('Landing.contact');
  const f = useTranslations('Forms');
  const locale = useLocale() as 'pt-BR' | 'en';
  const message = useFieldError();
  const base = useId();
  const [values, setValues] = useState<ContactValues>(EMPTY);
  const [errors, setErrors] = useState<FieldErrors<ContactField>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const busy = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const successRef = useRef<HTMLDivElement>(null);

  const set = <K extends keyof ContactValues>(key: K, value: ContactValues[K]) =>
    setValues((prev) => ({ ...prev, [key]: value }));

  const focusFirstInvalid = () =>
    setTimeout(
      () => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      0,
    );

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    const check = validateContact(values, locale);
    if (!check.ok) {
      setErrors(check.errors);
      setFormError(f('errors.summary'));
      focusFirstInvalid();
      return;
    }
    busy.current = true;
    setErrors({});
    setFormError(null);
    setPhase('sending');
    const outcome = await submitLead('contact', check.data, CONTACT_FIELDS);
    busy.current = false;
    if (outcome.kind === 'success') {
      setPhase('success');
      setTimeout(() => successRef.current?.focus(), 0);
      return;
    }
    setPhase('idle');
    if (outcome.kind === 'rateLimited') setFormError(f('errors.rateLimited'));
    else if (outcome.kind === 'invalid') {
      setErrors(outcome.errors);
      setFormError(f('errors.summary'));
      focusFirstInvalid();
    } else setFormError(f('errors.network'));
  }

  if (phase === 'success') {
    return (
      <div
        ref={successRef}
        tabIndex={-1}
        role="status"
        data-testid="contact-success"
        className="border border-border bg-state-ok-surface p-6 text-foreground outline-none"
      >
        <p className="text-xl font-semibold">{t('successTitle')}</p>
        <p className="mt-2 text-sm">{t('successText')}</p>
      </div>
    );
  }

  return (
    <form
      ref={formRef}
      noValidate
      onSubmit={onSubmit}
      data-testid="contact-form"
      aria-busy={phase === 'sending'}
      className="relative grid gap-5"
    >
      <div className="grid gap-5 sm:grid-cols-2">
        <FormField
          id={`${base}-name`}
          testId="contact-name"
          label={f('name')}
          name="name"
          autoComplete="name"
          value={values.name}
          onChange={(e) => set('name', e.target.value)}
          error={message(errors.name)}
          maxLength={120}
        />
        <FormField
          id={`${base}-email`}
          testId="contact-email"
          label={f('email')}
          name="email"
          type="email"
          autoComplete="email"
          inputMode="email"
          value={values.email}
          onChange={(e) => set('email', e.target.value)}
          error={message(errors.email)}
          maxLength={254}
        />
      </div>
      <TextareaField
        id={`${base}-message`}
        testId="contact-message"
        label={f('message')}
        hint={f('messageHint')}
        name="message"
        value={values.message}
        onChange={(e) => set('message', e.target.value)}
        error={message(errors.message)}
        maxLength={4000}
      />
      <Honeypot value={values.fax_only} onChange={(v) => set('fax_only', v)} />
      <ConsentField
        checked={values.consent}
        onChange={(v) => set('consent', v)}
        error={message(errors.consent)}
      />
      <FormError message={formError} testId="contact-error" />
      <div>
        <Button type="submit" size="lg" disabled={phase === 'sending'} data-testid="contact-submit">
          {phase === 'sending' ? t('sending') : t('submit')}
        </Button>
      </div>
    </form>
  );
}
