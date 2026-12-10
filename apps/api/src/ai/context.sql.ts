import { Prisma } from '../generated/prisma/client.js';
import { NO_READING_SQL, type RawClient } from '../devices/series.sql.js';
import type { DailyRow } from './context.js';

/**
 * Raw SQL of the AI context. Raw queries bypass the tenant safety net, so every statement carries
 * an explicit `"tenantId" = ...` condition next to the device id; the unit test asserts it on the
 * generated text (same rule as reports/reports.sql.ts).
 */
export interface DailyQuery {
  tenantId: string;
  deviceId: string;
  /** Inclusive start, exclusive end. */
  from: Date;
  to: Date;
  /** IANA zone used to bucket readings into local days. */
  timeZone: string;
}

/** Per local day and probe: min, average, max (°C) and the reading count. */
export function dailyAggregatesSql(q: DailyQuery): Prisma.Sql {
  return Prisma.sql`
    SELECT x."day" AS "day",
           (x."ord" - 1)::int AS "probe",
           (min(x."c") / 100.0)::float8 AS "minC",
           (avg(x."c") / 100.0)::float8 AS "avgC",
           (max(x."c") / 100.0)::float8 AS "maxC",
           count(*)::int AS "readings"
    FROM (
      SELECT to_char((r."receivedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${q.timeZone}::text, 'YYYY-MM-DD') AS "day",
             t."ord" AS "ord",
             t."c" AS "c"
      FROM "Reading" r
      CROSS JOIN LATERAL unnest(r."temps") WITH ORDINALITY AS t("c", "ord")
      WHERE r."tenantId" = ${q.tenantId}
        AND r."deviceId" = ${q.deviceId}
        AND r."receivedAt" >= ${q.from.toISOString()}::timestamp
        AND r."receivedAt" < ${q.to.toISOString()}::timestamp
        AND t."c" <> ${NO_READING_SQL}
    ) x
    GROUP BY x."day", x."ord"
    ORDER BY x."day", x."ord"`;
}

export async function queryDailyAggregates(client: RawClient, q: DailyQuery): Promise<DailyRow[]> {
  return client.$queryRaw<DailyRow[]>(dailyAggregatesSql(q));
}
