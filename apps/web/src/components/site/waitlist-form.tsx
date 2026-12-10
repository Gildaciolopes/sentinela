'use client';

import { BUSINESS_TYPES } from '@sentinela/schemas';
import { useLocale, useTranslations } from 'next-intl';
import { useId, useRef, useState, type FormEvent } from 'react';

import { FormError, FormField } from '@/components/form-field';
import { ConsentField, Honeypot, SelectField, useFieldError } from '@/components/site/lead-parts';
import { Button } from '@/components/ui/button';
import {
  WAITLIST_FIELDS,
  submitLead,
  validateWaitlist,
  type FieldErrors,
  type WaitlistField,
  type WaitlistValues,
} from '@/lib/lead-forms';

const EMPTY: WaitlistValues = {
  name: '',
  email: '',
  businessType: '',
  units: '1',
  city: '',
  consent: false,
  fax_only: '',
};

type Phase = 'idle' | 'sending' | 'success';

export function WaitlistForm() {
  const t = useTranslations('Landing.waitlist');
  const f = useTranslations('Forms');
  const locale = useLocale() as 'pt-BR' | 'en';
  const message = useFieldError();
  const base = useId();
  const [values, setValues] = useState<WaitlistValues>(EMPTY);
  const [errors, setErrors] = useState<FieldErrors<WaitlistField>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const busy = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const successRef = useRef<HTMLDivElement>(null);

  const set = <K extends keyof WaitlistValues>(key: K, value: WaitlistValues[K]) =>
    setValues((prev) => ({ ...prev, [key]: value }));

  const focusFirstInvalid = () =>
    setTimeout(
      () => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      0,
    );

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return; // no double submit
    const check = validateWaitlist(values, locale);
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
    const outcome = await submitLead('waitlist', check.data, WAITLIST_FIELDS);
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
        data-testid="waitlist-success"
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
      data-testid="waitlist-form"
      aria-busy={phase === 'sending'}
      className="relative grid gap-5"
    >
      <div className="grid gap-5 sm:grid-cols-2">
        <FormField
          id={`${base}-name`}
          testId="waitlist-name"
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
          testId="waitlist-email"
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
        <SelectField
          id={`${base}-business`}
          testId="waitlist-business"
          label={f('businessType')}
          name="businessType"
          value={values.businessType}
          onChange={(e) => set('businessType', e.target.value)}
          error={message(errors.businessType)}
        >
          <option value="">{f('businessTypePlaceholder')}</option>
          {BUSINESS_TYPES.map((type) => (
            <option key={type} value={type}>
              {f(`business.${type}`)}
            </option>
          ))}
        </SelectField>
        <FormField
          id={`${base}-units`}
          testId="waitlist-units"
          label={f('units')}
          hint={f('unitsHint')}
          name="units"
          type="number"
          inputMode="numeric"
          min={1}
          max={500}
          step={1}
          value={values.units}
          onChange={(e) => set('units', e.target.value)}
          error={message(errors.units)}
        />
        <FormField
          id={`${base}-city`}
          testId="waitlist-city"
          label={f('city')}
          name="city"
          autoComplete="address-level2"
          value={values.city}
          onChange={(e) => set('city', e.target.value)}
          error={message(errors.city)}
          maxLength={120}
          className="sm:max-w-none"
        />
      </div>

      <Honeypot value={values.fax_only} onChange={(v) => set('fax_only', v)} />
      <ConsentField
        checked={values.consent}
        onChange={(v) => set('consent', v)}
        error={message(errors.consent)}
      />
      <FormError message={formError} testId="waitlist-error" />
      <div>
        <Button
          type="submit"
          size="lg"
          disabled={phase === 'sending'}
          data-testid="waitlist-submit"
        >
          {phase === 'sending' ? t('sending') : t('submit')}
        </Button>
      </div>
    </form>
  );
}
