import { AckLinkViewSchema } from '@sentinela/schemas';
import { getTranslations, setRequestLocale } from 'next-intl/server';

import { AckCard } from '@/components/ack-card';
import { Panel } from '@/components/panel';
import { serverFetchRaw } from '@/lib/api';

export const dynamic = 'force-dynamic';

/** Public page behind the e-mail link. The GET only reads; acknowledging is an explicit click. */
export default async function AckPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('Ack');
  const rawToken = (await searchParams).token;
  const token = Array.isArray(rawToken) ? rawToken[0] : rawToken;

  let view = null;
  if (token) {
    const { status, body } = await serverFetchRaw(`/ack/${encodeURIComponent(token)}`);
    const parsed = status === 200 ? AckLinkViewSchema.safeParse(body) : null;
    if (parsed?.success) view = parsed.data;
  }

  if (!token || !view) {
    return (
      <div data-testid="ack-page" data-state="invalid">
        <Panel title={t('invalidTitle')} titleId="ack-title">
          <div className="px-5 py-6">
            <p
              role="alert"
              data-testid="ack-error"
              className="rounded-md border border-state-alarm bg-state-alarm-surface px-3 py-2 text-sm text-state-alarm"
            >
              {t('invalid')}
            </p>
          </div>
        </Panel>
      </div>
    );
  }

  return (
    <div data-testid="ack-page" data-state={view.ack ? 'acknowledged' : 'pending'}>
      <Panel title={t('title')} titleId="ack-title">
        <AckCard token={token} initial={view} />
      </Panel>
    </div>
  );
}
