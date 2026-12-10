import { Prisma } from '../generated/prisma/client.js';
import { NO_READING_SQL, type RawClient } from '../devices/series.sql.js';

/**
 * The raw SQL of the temperature report. Raw queries bypass the tenant safety net, so every
 * statement here MUST carry an explicit `"tenantId" = ...` condition next to the device ids; the
 * unit test asserts it on the generated text (same rule as devices/series.sql.ts).
 */

export interface ReadingRow {
  deviceId: string;
  /** Epoch milliseconds of `receivedAt`. */
  epochMs: number;
  /** The four probe slots in centi-degrees; -32768 = no reading. */
  temps: number[];
}

export interface ReadingsQuery {
  tenantId: string;
  /** Defence in depth: the devices belong to this site, and so must the rows. */
  siteId: string;
  deviceIds: readonly string[];
  /** Inclusive start, exclusive end. */
  from: Date;
  to: Date;
}

/** Most readings one report reads; above it the period must be shortened (422). */
export const MAX_REPORT_READINGS = 600_000;

const readingFilters = (q: ReadingsQuery): Prisma.Sql => Prisma.sql`
    WHERE r."tenantId" = ${q.tenantId}
      AND r."siteId" = ${q.siteId}
      AND r."deviceId" = ANY(${[...q.deviceIds]}::text[])
      AND r."receivedAt" >= ${q.from.toISOString()}::timestamp
      AND r."receivedAt" < ${q.to.toISOString()}::timestamp`;

/** How many rows {@link readingsSql} returns for the same filters. */
export function readingsCountSql(q: ReadingsQuery): Prisma.Sql {
  return Prisma.sql`SELECT count(*)::int AS "count" FROM "Reading" r${readingFilters(q)}`;
}

export async function countReadings(client: RawClient, q: ReadingsQuery): Promise<number> {
  if (q.deviceIds.length === 0) return 0;
  const rows = await client.$queryRaw<{ count: number }[]>(readingsCountSql(q));
  return Number(rows[0]?.count ?? 0);
}

/** Every reading of the devices in `[from, to)`, oldest first, with all probe slots. */
export function readingsSql(q: ReadingsQuery): Prisma.Sql {
  return Prisma.sql`
    SELECT r."deviceId" AS "deviceId",
           (extract(epoch FROM r."receivedAt") * 1000)::float8 AS "epochMs",
           r."temps" AS "temps"
    FROM "Reading" r${readingFilters(q)}
    ORDER BY r."deviceId", r."receivedAt", r."id"`;
}

/** The readings of the devices, one query per device so no single result set grows unbounded. */
export async function queryReadings(client: RawClient, q: ReadingsQuery): Promise<ReadingRow[]> {
  const rows: ReadingRow[] = [];
  for (const id of q.deviceIds) {
    rows.push(...(await client.$queryRaw<ReadingRow[]>(readingsSql({ ...q, deviceIds: [id] }))));
  }
  return rows;
}

export interface ThresholdRow {
  deviceId: string;
  channel: number;
  code: 'TEMP_HIGH' | 'TEMP_LOW';
  threshold: number;
}

export interface ThresholdsQuery {
  tenantId: string;
  deviceIds: readonly string[];
  /** End of the period: only alarms opened up to it count. */
  periodEnd: Date;
}

/**
 * The latest threshold of each TEMP_HIGH / TEMP_LOW alarm per device and probe channel, opened by
 * the end of the interval these alarms stand in for: the time before the device's first applied
 * configuration (from the limits history), at most the end of the period. A device without any
 * history uses the whole period.
 */
export function thresholdsSql(q: ThresholdsQuery): Prisma.Sql {
  const end = q.periodEnd.toISOString();
  return Prisma.sql`
    SELECT DISTINCT ON (a."deviceId", a."channel", a."code")
           a."deviceId" AS "deviceId",
           a."channel"::int AS "channel",
           a."code"::text AS "code",
           a."threshold"::float8 AS "threshold"
    FROM "Alarm" a
    WHERE a."tenantId" = ${q.tenantId}
      AND a."deviceId" = ANY(${[...q.deviceIds]}::text[])
      AND a."code"::text IN ('TEMP_HIGH', 'TEMP_LOW')
      AND a."threshold" IS NOT NULL
      AND a."openedAt" <= LEAST(
        ${end}::timestamp,
        COALESCE(
          (SELECT min(h."appliedAt") FROM "DeviceConfigHistory" h
            WHERE h."tenantId" = ${q.tenantId} AND h."deviceId" = a."deviceId"),
          ${end}::timestamp))
    ORDER BY a."deviceId", a."channel", a."code", a."openedAt" DESC, a."id" DESC`;
}

export async function queryThresholds(
  client: RawClient,
  q: ThresholdsQuery,
): Promise<ThresholdRow[]> {
  if (q.deviceIds.length === 0) return [];
  return client.$queryRaw<ThresholdRow[]>(thresholdsSql(q));
}

/** Centi-degree slots of a reading row that carry a value (the wire marks "none" with -32768). */
export const hasSlotValue = (centi: number | undefined): centi is number =>
  centi !== undefined && centi !== null && centi !== NO_READING_SQL;
