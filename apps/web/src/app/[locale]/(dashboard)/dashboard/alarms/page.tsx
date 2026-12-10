import { AlarmWithAckListSchema, SiteListSchema } from '@sentinela/schemas';
import { getTranslations, setRequestLocale } from 'next-intl/server';

import { AlarmsBoard } from '@/components/alarms-board';
import { ForbiddenPanel, LoadError } from '@/components/notices';
import { getMe, serverFetchRaw } from '@/lib/api';

export const dynamic = 'force-dynamic';

async function load(state: 'open' | 'closed', limit: number) {
  const { status, body } = await serverFetchRaw(`/alarms?state=${state}&limit=${limit}`);
  if (status !== 200) return null;
  const parsed = AlarmWithAckListSchema.safeParse(body);
  return parsed.success ? parsed.data.alarms : null;
}

export default async function AlarmsPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('AlarmsPage');
  const me = await getMe(locale);
  if (!me) return <LoadError />;
  if (!me.permissions.includes('alarm:read')) return <ForbiddenPanel />;

  const [open, closed, sitesRaw] = await Promise.all([
    load('open', 500),
    load('closed', 200),
    serverFetchRaw('/sites'),
  ]);
  const sitesParsed = sitesRaw.status === 200 ? SiteListSchema.safeParse(sitesRaw.body) : null;
  const sites = sitesParsed?.success
    ? sitesParsed.data.sites.map((s) => ({ id: s.id, name: s.name, timezone: s.timezone }))
    : [];

  return (
    <div className="grid gap-4">
      <h1 className="text-3xl font-semibold tracking-tight">{t('title')}</h1>
      <AlarmsBoard
        open={open}
        closed={closed}
        sites={sites}
        canAck={me.permissions.includes('alarm:ack')}
      />
    </div>
  );
}
