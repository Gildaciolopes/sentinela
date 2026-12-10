import { z } from 'zod';
import { AlarmCodeSchema, DeviceSummarySchema } from './devices.js';

/** Owner's home and device charts (see docs/architecture.md). */

const id = z.string().min(1).max(64);
const isoDate = z.iso.datetime();

/**
 * Lower rank = more urgent. 0 open critical alarm, 1 open door alarm, 2 open probe/silent/anomaly alarm,
 * 3 offline, 4 within 1.0 C of the high or low limit, 5 normal. Ranks 3 and up order devices by the
 * distance to the nearest known limit. Limits are the thresholds of the device's latest
 * TEMP_HIGH / TEMP_LOW alarm for a device never configured (feature 007 provides the configured
 * limits, applied first, else desired); a device that
 * never alarmed has none.
 */
export const RiskRankSchema = z.number().int().min(0).max(5);
export type RiskRank = z.infer<typeof RiskRankSchema>;

export const SeriesPointSchema = z.object({
  t: isoDate,
  /** °C; null when the bucket has no valid reading for that probe. */
  min: z.number().nullable(),
  avg: z.number().nullable(),
  max: z.number().nullable(),
});
export type SeriesPoint = z.infer<typeof SeriesPointSchema>;

export const OverviewDeviceSchema = DeviceSummarySchema.extend({
  risk: RiskRankSchema,
  /** Worst open alarm code, if any. */
  worstAlarm: AlarmCodeSchema.nullable(),
  /** Probe 1 high limit in °C when known (latest TEMP_HIGH alarm threshold; configuration later). */
  highLimitC: z.number().nullable(),
  /** Last 6 hours of probe 1, at most 72 points. */
  spark: z.array(SeriesPointSchema).max(72),
});
export type OverviewDevice = z.infer<typeof OverviewDeviceSchema>;

export const OverviewSiteSchema = z.object({
  id,
  name: z.string(),
  timezone: z.string(),
  risk: RiskRankSchema,
  openAlarms: z.number().int().nonnegative(),
  devices: z.array(OverviewDeviceSchema),
});
export type OverviewSite = z.infer<typeof OverviewSiteSchema>;

/** Sites ordered by risk (most urgent first), devices inside each site likewise. */
export const OverviewSchema = z.object({
  sites: z.array(OverviewSiteSchema),
  generatedAt: isoDate,
});
export type Overview = z.infer<typeof OverviewSchema>;

export const SeriesRangeSchema = z.enum(['6h', '24h', '7d']);
export type SeriesRange = z.infer<typeof SeriesRangeSchema>;

export const DeviceSeriesSchema = z.object({
  range: SeriesRangeSchema,
  from: isoDate,
  to: isoDate,
  /** One series per probe slot in use (index = probe), each at most 200 points, oldest first. */
  probes: z.array(z.array(SeriesPointSchema).max(200)).max(4),
  highLimitC: z.number().nullable(),
  lowLimitC: z.number().nullable(),
  /** Alarm intervals overlapping the range, for bands on the chart. */
  alarms: z.array(
    z.object({
      code: AlarmCodeSchema,
      channel: z.number().int(),
      from: isoDate,
      to: isoDate.nullable(),
    }),
  ),
});
export type DeviceSeries = z.infer<typeof DeviceSeriesSchema>;
