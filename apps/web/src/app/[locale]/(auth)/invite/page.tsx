import { InvitationLookupSchema } from '@sentinela/schemas';
import { getTranslations, setRequestLocale } from 'next-intl/server';

import { InviteForm } from '@/components/invite-form';
import { Panel } from '@/components/panel';
import { buttonVariants } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import { serverFetchRaw } from '@/lib/api';
import { cn } from '@/lib/utils';

export const dynamic = 'force-dynamic';

export default async function InvitePage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('Invite');
  const rawToken = (await searchParams).token;
  const token = Array.isArray(rawToken) ? rawToken[0] : rawToken;

  let lookup = null;
  let limited = false;
  if (token) {
    const { status, body } = await serverFetchRaw(
      `/invitations/lookup?token=${encodeURIComponent(token)}`,
    );
    const parsed = status === 200 ? InvitationLookupSchema.safeParse(body) : null;
    if (parsed?.success) lookup = parsed.data;
    limited = status === 429;
  }

  // Throttled is not invalid: the invitation may be fine, the visitor only has to wait.
  if (limited) {
    return (
      <Panel title={t('tooManyTitle')} titleId="invite-title">
        <div className="px-5 py-6">
          <p
            role="alert"
            data-testid="invite-rate-limited"
            className="rounded-md border border-state-warning bg-state-warning-surface px-3 py-2 text-sm text-state-warning"
          >
            {t('tooMany')}
          </p>
        </div>
      </Panel>
    );
  }

  if (!token || !lookup) {
    return (
      <Panel title={t('invalidTitle')} titleId="invite-title">
        <div className="grid gap-4 px-5 py-6">
          <p
            role="alert"
            data-testid="invite-error"
            className="rounded-md border border-state-alarm bg-state-alarm-surface px-3 py-2 text-sm text-state-alarm"
          >
            {t('invalid')}
          </p>
          <Link href="/login" className={cn(buttonVariants({ variant: 'outline' }), 'w-fit')}>
            {t('toLogin')}
          </Link>
        </div>
      </Panel>
    );
  }

  const tr = await getTranslations('Roles');
  return (
    <Panel title={t('title')} titleId="invite-title">
      <div className="grid gap-5 px-5 py-6">
        <p className="text-sm">{t('lead', { tenant: lookup.tenantName })}</p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 font-mono text-xs">
          <dt className="tracking-[0.14em] text-muted-foreground uppercase">{t('email')}</dt>
          <dd data-testid="invite-email">{lookup.email}</dd>
          <dt className="tracking-[0.14em] text-muted-foreground uppercase">{t('role')}</dt>
          <dd>{tr(lookup.role)}</dd>
        </dl>
        <InviteForm token={token} email={lookup.email} />
      </div>
    </Panel>
  );
}
