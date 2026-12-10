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
  deviceIds: readonly string[];
  /** Inclusive start, exclusive end. */
  from: Date;
  to: Date;
}

/** Every reading of the devices in `[from, to)`, oldest first, with all probe slots. */
export function readingsSql(q: ReadingsQuery): Prisma.Sql {
  return Prisma.sql`
    SELECT r."deviceId" AS "deviceId",
           (extract(epoch FROM r."receivedAt") * 1000)::float8 AS "epochMs",
           r."temps" AS "temps"
    FROM "Reading" r
    WHERE r."tenantId" = ${q.tenantId}
      AND r."deviceId" = ANY(${[...q.deviceIds]}::text[])
      AND r."receivedAt" >= ${q.from.toISOString()}::timestamp
      AND r."receivedAt" < ${q.to.toISOString()}::timestamp
    ORDER BY r."deviceId", r."receivedAt", r."id"`;
}

export async function queryReadings(client: RawClient, q: ReadingsQuery): Promise<ReadingRow[]> {
  if (q.deviceIds.length === 0) return [];
  return client.$queryRaw<ReadingRow[]>(readingsSql(q));
}

export interface ThresholdRow {
  deviceId: string;
  channel: number;
  code: 'TEMP_HIGH' | 'TEMP_LOW';
  threshold: number;
}

/**
 * The latest threshold of each TEMP_HIGH / TEMP_LOW alarm per device and probe channel: the
 * fallback limits of a device that never had a configuration applied.
 */
export function thresholdsSql(q: { tenantId: string; deviceIds: readonly string[] }): Prisma.Sql {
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
    ORDER BY a."deviceId", a."channel", a."code", a."openedAt" DESC, a."id" DESC`;
}

export async function queryThresholds(
  client: RawClient,
  q: { tenantId: string; deviceIds: readonly string[] },
): Promise<ThresholdRow[]> {
  if (q.deviceIds.length === 0) return [];
  return client.$queryRaw<ThresholdRow[]>(thresholdsSql(q));
}

/** Centi-degree slots of a reading row that carry a value (the wire marks "none" with -32768). */
export const hasSlotValue = (centi: number | undefined): centi is number =>
  centi !== undefined && centi !== null && centi !== NO_READING_SQL;
