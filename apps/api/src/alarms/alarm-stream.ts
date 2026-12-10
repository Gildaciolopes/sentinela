import { AlarmStreamEventSchema, type AlarmStreamEvent } from '@sentinela/schemas';
import type { Request, Response } from 'express';
import type { Actor } from '../auth/actor.js';
import type { AlarmBus, AlarmSignal } from '../alerts/alarm-bus.js';

export const HEARTBEAT_MS = 15_000;

interface StreamDeps {
  bus: Pick<AlarmBus, 'subscribe'>;
  /** The scoped load: null when the alarm is not this actor's to see. */
  load: (actor: Actor, alarmId: string) => Promise<AlarmStreamEvent['alarm'] | null>;
  heartbeatMs?: number;
}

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
  let chain: Promise<void> = Promise.resolve();
  const handle = (signal: AlarmSignal): void => {
    chain = chain
      .then(async () => {
        if (closed) return;
        const alarm = await deps.load(actor, signal.alarmId);
        if (!alarm || closed) return;
        res.write(sseFrame(AlarmStreamEventSchema.parse({ type: signal.type, alarm })));
      })
      .catch(() => undefined); // a failed load must not end the stream
  };
  const unsubscribe = deps.bus.subscribe(tenantId, handle);
  const heartbeat = setInterval(() => {
    if (!closed) res.write(': keepalive\n\n');
  }, deps.heartbeatMs ?? HEARTBEAT_MS);

  req.on('close', () => {
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
  });
}
