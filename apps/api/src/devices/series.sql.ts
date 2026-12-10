import { Prisma } from '../generated/prisma/client.js';

/**
 * The only raw SQL of the dashboard. Raw queries bypass the tenant safety net, so every statement
 * here MUST carry an explicit `"tenantId" = ...` condition next to the device ids; the unit test
 * asserts it on the generated text. Keep this module small and reviewed.
 *
 * Buckets are aligned to the Unix epoch (`date_bin`), so a bucket is the same wall-clock slot for
 * every device. Temperatures are stored in centi-degrees with -32768 = no reading.
 */

export const NO_READING_SQL = -32768;
const EPOCH = '1970-01-01T00:00:00Z';

export interface BucketRow {
  deviceId: string;
  probe: number;
  /** Bucket start, epoch milliseconds. */
  epochMs: number;
  /** Centi-degrees as stored (fractional for avg). */
  minC: number;
  avgC: number;
  maxC: number;
}

export interface SeriesQuery {
  tenantId: string;
  deviceIds: readonly string[];
  /** Probe slot indexes (0-based). */
  probes: readonly number[];
  from: Date;
  to: Date;
  bucketSeconds: number;
}

/** One statement for any number of devices and probes: min/avg/max per (device, probe, bucket). */
export function seriesSql(q: SeriesQuery): Prisma.Sql {
  return Prisma.sql`
    SELECT r."deviceId" AS "deviceId",
           p.probe::int AS "probe",
           (extract(epoch FROM date_bin(make_interval(secs => ${q.bucketSeconds}::float8), r."receivedAt", ${EPOCH}::timestamp)) * 1000)::float8 AS "epochMs",
           min(t.v)::float8 AS "minC",
           avg(t.v)::float8 AS "avgC",
           max(t.v)::float8 AS "maxC"
    FROM "Reading" r
    CROSS JOIN LATERAL unnest(${[...q.probes]}::int[]) AS p(probe)
    CROSS JOIN LATERAL (SELECT r."temps"[p.probe + 1] AS v) t
    WHERE r."tenantId" = ${q.tenantId}
      AND r."deviceId" = ANY(${[...q.deviceIds]}::text[])
      AND r."receivedAt" >= ${q.from.toISOString()}::timestamp
      AND r."receivedAt" <= ${q.to.toISOString()}::timestamp
      AND t.v IS NOT NULL
      AND t.v <> ${NO_READING_SQL}
    GROUP BY r."deviceId", p.probe, 3`;
}

/** Minimal client surface so tests can fake it. */
export interface RawClient {
  $queryRaw<T>(query: Prisma.Sql): Promise<T>;
}

export async function queryBuckets(client: RawClient, q: SeriesQuery): Promise<BucketRow[]> {
  if (q.deviceIds.length === 0 || q.probes.length === 0) return [];
  return client.$queryRaw<BucketRow[]>(seriesSql(q));
}

export interface LimitRow {
  deviceId: string;
  code: 'TEMP_HIGH' | 'TEMP_LOW';
  threshold: number;
}

/**
 * The latest threshold of each TEMP_HIGH / TEMP_LOW alarm on probe 1 per device, nothing else: one
 * row per (device, code) however long the alarm history is. Carries an explicit tenant condition.
 */
export function limitsSql(q: { tenantId: string; deviceIds: readonly string[] }): Prisma.Sql {
  return Prisma.sql`
    SELECT DISTINCT ON (a."deviceId", a."code")
           a."deviceId" AS "deviceId",
           a."code"::text AS "code",
           a."threshold"::float8 AS "threshold"
    FROM "Alarm" a
    WHERE a."tenantId" = ${q.tenantId}
      AND a."deviceId" = ANY(${[...q.deviceIds]}::text[])
      AND a."code"::text IN ('TEMP_HIGH', 'TEMP_LOW')
      AND a."channel" = 0
      AND a."threshold" IS NOT NULL
    ORDER BY a."deviceId", a."code", a."openedAt" DESC, a."id" DESC`;
}

export async function queryLimits(
  client: RawClient,
  q: { tenantId: string; deviceIds: readonly string[] },
): Promise<{ high: Map<string, number>; low: Map<string, number> }> {
  const high = new Map<string, number>();
  const low = new Map<string, number>();
  if (q.deviceIds.length === 0) return { high, low };
  for (const r of await client.$queryRaw<LimitRow[]>(limitsSql(q))) {
    (r.code === 'TEMP_HIGH' ? high : low).set(r.deviceId, r.threshold);
  }
  return { high, low };
}
