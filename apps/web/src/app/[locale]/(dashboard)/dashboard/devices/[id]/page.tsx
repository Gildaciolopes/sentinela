import {
  AlarmWithAckListSchema,
  DeviceConfigViewSchema,
  DeviceSeriesSchema,
  DeviceSummarySchema,
  SiteDetailSchema,
} from '@sentinela/schemas';
import { setRequestLocale } from 'next-intl/server';

import { AskBox } from '@/components/ask-box';
import { ConfigPanel } from '@/components/config-panel';
import { DeviceAlarms } from '@/components/device-alarms';
import { DeviceView } from '@/components/device-view';
import { ForbiddenPanel, LoadError, TenantInactiveNotice } from '@/components/notices';
import { getMe, serverFetchRaw, serverGet } from '@/lib/api';
import { hitLimit } from '@/lib/alarms-view';

export const dynamic = 'force-dynamic';

const OPEN_LIMIT = 500;
const CLOSED_LIMIT = 200;

/** One device's alarms by state; the API filters by device, so a busy tenant cannot push them out. */
async function loadAlarms(deviceId: string, state: 'open' | 'closed', limit: number) {
  const { status, body } = await serverFetchRaw(
    `/alarms?deviceId=${encodeURIComponent(deviceId)}&state=${state}&limit=${limit}`,
  );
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
  const [siteRaw, seriesRaw, configRaw, open, closed] = await Promise.all([
    serverFetchRaw(`/sites/${encodeURIComponent(device.siteId)}`),
    serverFetchRaw(`/devices/${encodeURIComponent(device.id)}/series?range=24h`),
    serverFetchRaw(`/devices/${encodeURIComponent(device.id)}/config`),
    canReadAlarms ? loadAlarms(device.id, 'open', OPEN_LIMIT) : Promise.resolve([]),
    canReadAlarms ? loadAlarms(device.id, 'closed', CLOSED_LIMIT) : Promise.resolve([]),
  ]);
  const siteParsed = siteRaw.status === 200 ? SiteDetailSchema.safeParse(siteRaw.body) : null;
  const site = siteParsed?.success
    ? { id: siteParsed.data.id, name: siteParsed.data.name, timezone: siteParsed.data.timezone }
    : null;
  const seriesParsed =
    seriesRaw.status === 200 ? DeviceSeriesSchema.safeParse(seriesRaw.body) : null;
  const configParsed =
    configRaw.status === 200 ? DeviceConfigViewSchema.safeParse(configRaw.body) : null;
  const alarms = open === null || closed === null ? null : [...open, ...closed];
  const limited =
    hitLimit(open, OPEN_LIMIT) || hitLimit(closed, CLOSED_LIMIT) ? (alarms?.length ?? null) : null;

  return (
    <div className="grid gap-6">
      <DeviceView
        initialDevice={device}
        initialSeries={seriesParsed?.success ? seriesParsed.data : null}
        site={site}
        locale={locale}
        now={Date.now()}
      />
      <ConfigPanel
        deviceId={device.id}
        initial={configParsed?.success ? configParsed.data : null}
        canEdit={me.permissions.includes('threshold:configure')}
        timeZone={site?.timezone ?? 'UTC'}
        latestTempsC={device.lastReading?.tempsC ?? []}
      />
      {me.permissions.includes('device:read') ? <AskBox deviceId={device.id} /> : null}
      {canReadAlarms ? (
        <DeviceAlarms
          alarms={alarms}
          limited={limited}
          deviceId={device.id}
          timeZone={site?.timezone ?? 'UTC'}
          canAck={me.permissions.includes('alarm:ack')}
        />
      ) : null}
    </div>
  );
}
