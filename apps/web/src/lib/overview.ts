import type {
  AlarmCode,
  AlarmStreamEvent,
  Overview,
  OverviewDevice,
  OverviewSite,
  RiskRank,
} from '@sentinela/schemas';

/** Pure helpers for the owner's home: risk order, state chips and live updates from the stream. */

export type RiskTone = 'alarm' | 'warning' | 'muted' | 'ok';
export type RiskKind = 'alarm' | 'alarmMinor' | 'offline' | 'near' | 'ok';

/** Risk rank an open alarm of this code implies (0 is the most urgent). */
export function rankForCode(code: AlarmCode): RiskRank {
  if (code === 'TEMP_HIGH' || code === 'TEMP_LOW' || code === 'POWER_LOSS') return 0;
  if (code === 'DOOR_OPEN') return 1;
  return 2;
}

/** Chip label key and colour token for a risk rank. State is never carried by colour alone. */
export function riskPresentation(risk: RiskRank): { kind: RiskKind; tone: RiskTone } {
  if (risk <= 1) return { kind: 'alarm', tone: 'alarm' };
  if (risk === 2) return { kind: 'alarmMinor', tone: 'warning' };
  if (risk === 3) return { kind: 'offline', tone: 'muted' };
  if (risk === 4) return { kind: 'near', tone: 'warning' };
  return { kind: 'ok', tone: 'ok' };
}

/** Stable sort by risk (most urgent first); equal ranks keep the order the API sent. */
function byRisk<T extends { risk: RiskRank }>(items: T[]): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.risk - b.item.risk || a.index - b.index)
    .map((e) => e.item);
}

/** Sites and the devices inside each ordered by risk. The API already sends this order. */
export function orderOverview(overview: Overview): Overview {
  return {
    ...overview,
    sites: byRisk(overview.sites).map((site) => ({ ...site, devices: byRisk(site.devices) })),
  };
}

export function siteRisk(devices: OverviewDevice[]): RiskRank {
  return devices.reduce<RiskRank>((min, d) => (d.risk < min ? d.risk : min), 5);
}

export function totalOpenAlarms(overview: Overview): number {
  return overview.sites.reduce((n, s) => n + s.openAlarms, 0);
}

export function totalDevices(overview: Overview): number {
  return overview.sites.reduce((n, s) => n + s.devices.length, 0);
}

/**
 * Applies one stream event right away so the home reorders before the next refetch corrects it.
 * opened: the device gains an alarm and takes the worse rank; closed: it loses one (rank drops to
 * offline/normal when none are left); acknowledged changes nothing here.
 */
export function applyAlarmEvent(overview: Overview, event: AlarmStreamEvent): Overview {
  if (event.type === 'acknowledged') return overview;
  const { alarm } = event;
  const opened = event.type === 'opened' && alarm.state === 'OPEN';
  let touched = false;
  const sites = overview.sites.map((site): OverviewSite => {
    if (site.id !== alarm.siteId) return site;
    let siteDelta = 0;
    const devices = site.devices.map((d): OverviewDevice => {
      if (d.id !== alarm.deviceId) return d;
      touched = true;
      if (opened) {
        siteDelta = 1;
        const rank = rankForCode(alarm.code);
        const worse = rank < d.risk;
        return {
          ...d,
          openAlarms: d.openAlarms + 1,
          risk: worse ? rank : d.risk,
          worstAlarm: worse || d.worstAlarm === null ? alarm.code : d.worstAlarm,
        };
      }
      if (d.openAlarms === 0) return d;
      siteDelta = -1;
      const left = d.openAlarms - 1;
      return {
        ...d,
        openAlarms: left,
        ...(left === 0 ? { risk: (d.online ? 5 : 3) as RiskRank, worstAlarm: null } : {}),
      };
    });
    const next = { ...site, devices, openAlarms: Math.max(0, site.openAlarms + siteDelta) };
    return { ...next, risk: siteRisk(devices) };
  });
  return touched ? orderOverview({ ...overview, sites }) : overview;
}
