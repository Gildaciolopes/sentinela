import {
  AlarmWithAckListSchema,
  DeviceSeriesSchema,
  DeviceSummarySchema,
  SiteDetailSchema,
} from '@sentinela/schemas';
import { setRequestLocale } from 'next-intl/server';

import { DeviceAlarms } from '@/components/device-alarms';
import { DeviceView } from '@/components/device-view';
import { ForbiddenPanel, LoadError, TenantInactiveNotice } from '@/components/notices';
import { getMe, serverFetchRaw, serverGet } from '@/lib/api';
import { forDevice } from '@/lib/alarms-view';

export const dynamic = 'force-dynamic';

async function loadAlarms(state: 'open' | 'closed', limit: number) {
  const { status, body } = await serverFetchRaw(`/alarms?state=${state}&limit=${limit}`);
  if (status !== 200) return null;
  const parsed = AlarmWithAckListSchema.safeParse(body);
  return parsed.success ? parsed.data.alarms : null;
}

export default async function DevicePage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  const me = await getMe(locale);
  if (!me) return <LoadError />;

  // 404 renders the not-found page (with the surprised owl), 403 the forbidden panel.
  const result = await serverGet(`/devices/${encodeURIComponent(id)}`, DeviceSummarySchema, locale);
  if (!result.ok) {
    if (result.kind === 'inactive') return <TenantInactiveNotice />;
    if (result.kind === 'forbidden') return <ForbiddenPanel kind="device" />;
    return <LoadError />;
  }
  const device = result.data;

  const canReadAlarms = me.permissions.includes('alarm:read');
  const [siteRaw, seriesRaw, open, closed] = await Promise.all([
    serverFetchRaw(`/sites/${encodeURIComponent(device.siteId)}`),
    serverFetchRaw(`/devices/${encodeURIComponent(device.id)}/series?range=24h`),
    canReadAlarms ? loadAlarms('open', 500) : Promise.resolve([]),
    canReadAlarms ? loadAlarms('closed', 200) : Promise.resolve([]),
  ]);
  const siteParsed = siteRaw.status === 200 ? SiteDetailSchema.safeParse(siteRaw.body) : null;
  const site = siteParsed?.success
    ? { id: siteParsed.data.id, name: siteParsed.data.name, timezone: siteParsed.data.timezone }
    : null;
  const seriesParsed =
    seriesRaw.status === 200 ? DeviceSeriesSchema.safeParse(seriesRaw.body) : null;
  const alarms =
    open === null || closed === null ? null : forDevice([...open, ...closed], device.id);

  return (
    <div className="grid gap-6">
      <DeviceView
        initialDevice={device}
        initialSeries={seriesParsed?.success ? seriesParsed.data : null}
        site={site}
        locale={locale}
      />
      {canReadAlarms ? (
        <DeviceAlarms
          alarms={alarms}
          deviceId={device.id}
          timeZone={site?.timezone ?? 'UTC'}
          canAck={me.permissions.includes('alarm:ack')}
        />
      ) : null}
    </div>
  );
}
