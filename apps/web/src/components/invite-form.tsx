'use client';

import { PASSWORD_MIN_LENGTH } from '@sentinela/schemas';
import { useTranslations } from 'next-intl';
import { useRef, useState, type FormEvent } from 'react';

import { FormError, FormField } from '@/components/form-field';
import { Button } from '@/components/ui/button';
import { useRouter } from '@/i18n/navigation';
import { clientFetch, errorKey } from '@/lib/client-api';

export function InviteForm({ token, email }: { token: string; email: string }) {
  const t = useTranslations('Invite');
  const te = useTranslations('Errors');
  const router = useRouter();
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = String(data.get('name') ?? '').trim();
    const password = String(data.get('password') ?? '');
    const confirm = String(data.get('confirm') ?? '');

    const short = password.length < PASSWORD_MIN_LENGTH;
    const mismatch = !short && password !== confirm;
    setPasswordError(short ? t('tooShort', { min: PASSWORD_MIN_LENGTH }) : null);
    setConfirmError(mismatch ? t('mismatch') : null);
    setError(null);
    if (short) {
      document.getElementById('invite-password')?.focus();
      return;
    }
    if (mismatch) {
      document.getElementById('invite-confirm')?.focus();
      return;
    }

    setBusy(true);
    const accepted = await clientFetch('/invitations/accept', {
      method: 'POST',
      body: { token, name, password },
    });
    if (!accepted.ok) {
      setBusy(false);
      setError(te(errorKey(accepted.code)));
      queueMicrotask(() => errorRef.current?.focus());
      return;
    }
    const signedIn = await clientFetch('/auth/sign-in/email', {
      method: 'POST',
      body: { email, password },
    });
    if (signedIn.ok) {
      router.replace('/dashboard');
      router.refresh();
    } else {
      // The account exists; only the automatic sign-in failed.
      router.replace('/login');
    }
  }

  return (
    <form data-testid="invite-form" onSubmit={onSubmit} className="grid gap-4" noValidate>
      <FormField
        id="invite-name"
        testId="invite-name"
        name="name"
        label={t('name')}
        autoComplete="name"
        required
        maxLength={120}
      />
      <FormField
        id="invite-password"
        testId="invite-password"
        name="password"
        type="password"
        label={t('password')}
        hint={t('passwordHint', { min: PASSWORD_MIN_LENGTH })}
        error={passwordError}
        autoComplete="new-password"
        required
        minLength={PASSWORD_MIN_LENGTH}
      />
      <FormField
        id="invite-confirm"
        testId="invite-confirm"
        name="confirm"
        type="password"
        label={t('confirm')}
        error={confirmError}
        autoComplete="new-password"
        required
      />
      <FormError message={error} testId="invite-error" ref={errorRef} />
      <Button type="submit" data-testid="invite-submit" disabled={busy}>
        {busy ? t('submitting') : t('submit')}
      </Button>
    </form>
  );
}
