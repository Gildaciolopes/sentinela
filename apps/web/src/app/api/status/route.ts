import { SystemStatusSchema, type WebStatus } from '@sentinela/schemas';

export const dynamic = 'force-dynamic';

const TIMEOUT_MS = 3000;

/**
 * Server-side proxy of the API `/health`. Always answers 200: the page shows "API unreachable"
 * when the API cannot be reached in time or answers something that is not a SystemStatus.
 * The API answers 503 with a valid body when degraded; that body is accepted.
 */
export async function GET(): Promise<Response> {
  const base = process.env.API_INTERNAL_URL ?? 'http://localhost:4000';
  let result: WebStatus = { reachable: false };

  try {
    const response = await fetch(`${base}/health`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const parsed = SystemStatusSchema.safeParse(await response.json());
    if (parsed.success) result = { reachable: true, system: parsed.data };
  } catch {
    // network error, timeout or non-JSON body: stays unreachable
  }

  return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
}
