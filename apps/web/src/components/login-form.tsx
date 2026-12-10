'use client';

import { useTranslations } from 'next-intl';
import { useRef, useState, type FormEvent } from 'react';

import { FormError, FormField } from '@/components/form-field';
import { Button } from '@/components/ui/button';
import { useRouter } from '@/i18n/navigation';
import { clientFetch, errorKey } from '@/lib/client-api';

export function LoginForm() {
  const t = useTranslations('Auth');
  const te = useTranslations('Errors');
  const router = useRouter();
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    const result = await clientFetch('/auth/sign-in/email', {
      method: 'POST',
      body: {
        email: String(data.get('email') ?? ''),
        password: String(data.get('password') ?? ''),
      },
    });
    if (result.ok) {
      router.replace('/dashboard');
      router.refresh();
      return;
    }
    setBusy(false);
    // Better Auth answers 401 (or 400/403) for bad credentials or a deactivated user: one generic
    // message, never revealing which.
    const generic = result.status >= 400 && result.status < 500;
    setError(generic ? t('invalid') : te(errorKey(result.code)));
    queueMicrotask(() => errorRef.current?.focus());
  }

  return (
    <form
      data-testid="login-form"
      onSubmit={onSubmit}
      className="grid gap-4"
      aria-describedby={error ? 'login-error-text' : undefined}
    >
      <FormField
        id="login-email"
        testId="login-email"
        name="email"
        type="email"
        label={t('email')}
        autoComplete="username"
        required
      />
      <FormField
        id="login-password"
        testId="login-password"
        name="password"
        type="password"
        label={t('password')}
        autoComplete="current-password"
        required
      />
      <FormError message={error} testId="login-error" ref={errorRef} />
      <Button type="submit" data-testid="login-submit" disabled={busy}>
        {busy ? t('submitting') : t('submit')}
      </Button>
    </form>
  );
}
