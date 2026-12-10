import { AlarmStreamEventSchema, type AlarmStreamEvent } from '@sentinela/schemas';
import type { Request, Response } from 'express';
import type { Actor } from '../auth/actor.js';
import type { AlarmBus, AlarmSignal } from '../alerts/alarm-bus.js';

export const HEARTBEAT_MS = 15_000;
/** The session and the actor are re-checked at most this often per connection. */
export const REAUTH_MS = 30_000;
/** A stream ends after this long; the client reconnects, which authenticates again. */
export const MAX_LIFETIME_MS = 10 * 60_000;

interface StreamDeps {
  bus: Pick<AlarmBus, 'subscribe'>;
  /** The scoped load: null when the alarm is not this actor's to see. */
  load: (actor: Actor, alarmId: string) => Promise<AlarmStreamEvent['alarm'] | null>;
  /**
   * The actor as of now: the session re-validated and the user, tenant status and site
   * assignments reloaded. null when the session is gone, the user inactive or no longer allowed
   * to read alarms.
   */
  authorize: () => Promise<Actor | null>;
  heartbeatMs?: number;
  reauthMs?: number;
  maxLifetimeMs?: number;
}

/** `event: end` tells the client the server closed on purpose (it decides whether to reconnect). */
export const END_FRAME = 'event: end\ndata: {}\n\n';

/** One SSE frame. `data` is a single line of JSON, so no escaping of newlines is needed. */
export function sseFrame(event: AlarmStreamEvent): string {
  return `event: alarm\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Serves `GET /api/alarms/stream`: Server-Sent Events of the actor's tenant, filtered by scope.
 * The headers switch off every layer of buffering (`no-transform` also keeps compression away,
 * `X-Accel-Buffering` is for reverse proxies). Signals are handled one at a time so events keep
 * their order; the interval and the subscription end with the connection.
 */
export function serveAlarmStream(
  actor: Actor,
  req: Pick<Request, 'on'>,
  res: Pick<Response, 'setHeader' | 'flushHeaders' | 'write' | 'end' | 'writableEnded'>,
  deps: StreamDeps,
): void {
  const tenantId = actor.tenantId;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write('retry: 3000\n: connected\n\n');
  if (!tenantId) {
    res.end();
    return;
  }

  let closed = false;
  let current = actor;
  let checkedAt = Date.now();
  let unsubscribe: () => void = () => undefined;

  const stop = (): void => {
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(lifetime);
    unsubscribe();
  };
  const finish = (): void => {
    if (closed) return;
    stop();
    res.write(END_FRAME);
    res.end();
  };

  /**
   * The actor to serve right now, or null after ending the stream. The check is cached for
   * `reauthMs` per connection; a failed check also ends the stream (fail closed, the client
   * reconnects and authenticates again).
   */
  const fresh = async (): Promise<Actor | null> => {
    if (Date.now() - checkedAt < (deps.reauthMs ?? REAUTH_MS)) return current;
    const next = await deps.authorize().catch(() => null);
    if (closed) return null;
    if (!next || next.tenantId !== tenantId || next.tenant?.status !== 'ACTIVE') {
      finish();
      return null;
    }
    current = next;
    checkedAt = Date.now();
    return current;
  };

  let chain: Promise<void> = Promise.resolve();
  const handle = (signal: AlarmSignal): void => {
    chain = chain
      .then(async () => {
        if (closed) return;
        const who = await fresh();
        if (!who) return;
        const alarm = await deps.load(who, signal.alarmId);
        if (!alarm || closed) return;
        res.write(sseFrame(AlarmStreamEventSchema.parse({ type: signal.type, alarm })));
      })
      .catch(() => undefined); // a failed load must not end the stream
  };
  unsubscribe = deps.bus.subscribe(tenantId, handle);
  const heartbeat = setInterval(() => {
    if (closed) return;
    res.write(': keepalive\n\n');
    // Re-checks when the cache is stale, so a signed-out stream does not idle until its cap.
    chain = chain
      .then(async () => {
        await fresh();
      })
      .catch(() => undefined);
  }, deps.heartbeatMs ?? HEARTBEAT_MS);
  const lifetime = setTimeout(finish, deps.maxLifetimeMs ?? MAX_LIFETIME_MS);

  req.on('close', stop);
}
