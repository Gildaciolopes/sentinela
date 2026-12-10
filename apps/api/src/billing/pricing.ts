import {
  DEVICES_PER_EQUIPMENT,
  priceForDevices,
  type ConfiguratorRequest,
  type Pricing,
  type PriceTier,
  type Quote,
} from '@sentinela/schemas';

/**
 * Tiers must cover every device count exactly once: start at 1, each tier begins right after the
 * previous one ends, only the last one is unbounded. Returns the problems (empty = valid).
 */
export function tierProblems(tiers: readonly PriceTier[]): string[] {
  const problems: string[] = [];
  const sorted = [...tiers].sort((a, b) => a.from - b.from);
  if (sorted.length === 0) return ['at least one tier is required'];
  if (sorted[0]?.from !== 1) problems.push('the first tier must start at device 1');
  sorted.forEach((t, i) => {
    const next = sorted[i + 1];
    if (t.to !== null && t.to < t.from) problems.push(`tier ${t.from}: "to" is below "from"`);
    if (next) {
      if (t.to === null) problems.push(`tier ${t.from}: only the last tier can be unbounded`);
      else if (next.from !== t.to + 1)
        problems.push(`tier ${t.from}: gap or overlap with the next`);
    } else if (t.to !== null) {
      problems.push('the last tier must be unbounded (to = null)');
    }
  });
  return problems;
}

/** Devices the configurator suggests for a site: one unit per piece of equipment (documented). */
export function devicesForSite(site: ConfiguratorRequest['sites'][number]): number {
  return site.equipment.reduce((n, e) => n + e.count * DEVICES_PER_EQUIPMENT[e.kind], 0);
}

export function buildQuote(pricing: Pricing, request: ConfiguratorRequest): Quote {
  const perSite = request.sites.map((s) => ({ name: s.name, devices: devicesForSite(s) }));
  const devices = perSite.reduce((n, s) => n + s.devices, 0);
  return {
    devices,
    monthlyCents: devices === 0 ? 0 : priceForDevices(pricing.tiers, devices),
    perSite,
    pricing,
  };
}

/** Monthly price of a pool of `devices` (0 devices cost nothing). */
export const monthlyCentsFor = (tiers: readonly PriceTier[], devices: number): number =>
  devices <= 0 ? 0 : priceForDevices(tiers, devices);
