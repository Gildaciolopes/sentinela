import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { IS_PUBLIC, SKIP_ORIGIN_CHECK } from '../src/auth/actor.js';
import { OriginGuard } from '../src/auth/origin.guard.js';
import { ApiError } from '../src/common/api-error.js';
import { WebhookController } from '../src/billing/webhook.controller.js';
import type { BillingPlatformStore, StoredEvent } from '../src/billing/billing-platform.store.js';
import type { BillingQueueProducer } from '../src/billing/queue.js';
import { tokenMatches, WebhookService } from '../src/billing/webhook.service.js';
import type { Config } from '../src/config.js';

const TOKEN = 'wh-token-0123456789abcdef';

function setup(token: string | undefined = TOKEN) {
  const log: string[] = [];
  const events = new Map<string, StoredEvent>();
  const store = {
    saveEvent: (e: { providerEventId: string; type: string; payload: unknown }) => {
      log.push(`save:${e.providerEventId}`);
      const existing = events.get(e.providerEventId);
      if (existing) return Promise.resolve({ event: existing, created: false });
      const event: StoredEvent = {
        id: `row-${events.size + 1}`,
        provider: 'fake',
        providerEventId: e.providerEventId,
        type: e.type,
        payload: e.payload,
        receivedAt: new Date(),
        processedAt: null,
        error: null,
      };
      events.set(e.providerEventId, event);
      return Promise.resolve({ event, created: true });
    },
  } as unknown as BillingPlatformStore;
  let failQueue = false;
  const queue = {
    enqueue: (id: string) => {
      log.push(`enqueue:${id}`);
      return failQueue ? Promise.reject(new Error('redis down')) : Promise.resolve();
    },
  } as unknown as BillingQueueProducer;
  const config = { billing: { provider: 'asaas', webhookToken: token } } as unknown as Config;
  const service = new WebhookService(config, store, queue);
  return {
    service,
    log,
    events,
    failQueue: () => (failQueue = true),
  };
}

const body = (id = 'evt_1') => ({
  id,
  event: 'PAYMENT_RECEIVED',
  dateCreated: '2026-12-10 10:00:00',
  payment: { id: 'pay_1', value: 49 },
});

const statusOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

describe('tokenMatches', () => {
  it('accepts only the exact secret', () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(tokenMatches(TOKEN, `${TOKEN} `)).toBe(false);
    expect(tokenMatches(TOKEN, TOKEN.toUpperCase())).toBe(false);
    expect(tokenMatches(TOKEN, TOKEN.slice(0, -1))).toBe(false);
    expect(tokenMatches(TOKEN, `${TOKEN}x`)).toBe(false);
  });

  it('missing, empty and different-length values never throw and never match', () => {
    for (const given of [undefined, '', 'a', 'x'.repeat(10_000)]) {
      expect(tokenMatches(TOKEN, given)).toBe(false);
    }
  });

  it('an unset server token refuses everything, including an empty header (fail closed)', () => {
    expect(tokenMatches(undefined, undefined)).toBe(false);
    expect(tokenMatches(undefined, '')).toBe(false);
    expect(tokenMatches('', '')).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
  });

  it('compares digests of equal length in constant time (no early exit on the first byte)', () => {
    // Behavioural proxy: a wrong first byte and a wrong last byte are refused the same way.
    expect(tokenMatches(TOKEN, `X${TOKEN.slice(1)}`)).toBe(false);
    expect(tokenMatches(TOKEN, `${TOKEN.slice(0, -1)}X`)).toBe(false);
  });
});

describe('WebhookService.receive', () => {
  it('a wrong, missing or empty token is a 401 with the same body, and nothing is stored', async () => {
    const w = setup();
    const bodies: string[] = [];
    for (const token of ['nope', undefined, '', `${TOKEN}0`]) {
      try {
        await w.service.receive(token, body());
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        expect((e as ApiError).getStatus()).toBe(401);
        bodies.push(JSON.stringify((e as ApiError).getResponse()));
      }
    }
    expect(new Set(bodies).size).toBe(1);
    expect(w.log).toEqual([]);
  });

  it('with no server token configured every request is a 401, even a "matching" empty one', async () => {
    const w = setup(undefined);
    expect(await statusOf(w.service.receive('', body()))).toBe(401);
    expect(await statusOf(w.service.receive(undefined, body()))).toBe(401);
    expect(w.log).toEqual([]);
  });

  it('stores the event BEFORE queueing it, then returns', async () => {
    const w = setup();
    const r = await w.service.receive(TOKEN, body('evt_7'));
    expect(r.duplicate).toBe(false);
    expect(w.log).toEqual(['save:evt_7', `enqueue:${r.eventId}`]);
    expect(w.events.get('evt_7')?.payload).toEqual(body('evt_7'));
  });

  it('a duplicate of a processed event answers at once, without queueing again', async () => {
    const w = setup();
    await w.service.receive(TOKEN, body('evt_1'));
    w.events.get('evt_1')!.processedAt = new Date();
    w.log.length = 0;
    const r = await w.service.receive(TOKEN, body('evt_1'));
    expect(r.duplicate).toBe(true);
    expect(w.log).toEqual(['save:evt_1']);
  });

  it('a duplicate of an event stored but never processed is queued again (its job was lost)', async () => {
    const w = setup();
    await w.service.receive(TOKEN, body('evt_1'));
    w.log.length = 0;
    const r = await w.service.receive(TOKEN, body('evt_1'));
    expect(r.duplicate).toBe(true);
    expect(w.log).toEqual(['save:evt_1', `enqueue:${r.eventId}`]);
  });

  it('when the queue is down the event stays stored and the provider is told to retry (non-2xx)', async () => {
    const w = setup();
    w.failQueue();
    await expect(w.service.receive(TOKEN, body('evt_1'))).rejects.toThrow('redis down');
    expect(w.events.has('evt_1')).toBe(true);
  });

  it('an authenticated body without an id or event is a 422, not stored', async () => {
    const w = setup();
    for (const bad of [{}, { id: 'x' }, { event: 'PAYMENT_CREATED' }, [], 'text', null]) {
      expect(await statusOf(w.service.receive(TOKEN, bad))).toBe(422);
    }
    expect(w.log).toEqual([]);
  });

  it('accepts payloads that gain fields', async () => {
    const w = setup();
    await w.service.receive(TOKEN, {
      ...body(),
      brandNewField: { a: 1 },
      payment: { id: 'p', extra: 1 },
    });
    expect(w.events.get('evt_1')?.payload).toMatchObject({ brandNewField: { a: 1 } });
  });
});

describe('webhook route wiring', () => {
  const handler = WebhookController.prototype.asaas;

  it('is public and skips only the origin check', () => {
    expect(Reflect.getMetadata(IS_PUBLIC, handler)).toBe(true);
    expect(Reflect.getMetadata(SKIP_ORIGIN_CHECK, handler)).toBe(true);
  });

  const ctx = (h: (...a: never[]) => unknown, origin?: string): ExecutionContext =>
    ({
      getHandler: () => h,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => ({ method: 'POST', headers: { origin } }) }),
    }) as unknown as ExecutionContext;

  it('the origin guard lets the marked public route through and still refuses everything else', () => {
    const guard = new OriginGuard({ webUrl: 'https://app.example' } as Config, new Reflector());
    expect(guard.canActivate(ctx(handler))).toBe(true);
    // an unmarked POST with no Origin is refused
    expect(() => guard.canActivate(ctx(() => undefined))).toThrow(ApiError);
    expect(() => guard.canActivate(ctx(() => undefined, 'https://evil.example'))).toThrow(ApiError);
  });

  it('SKIP_ORIGIN_CHECK alone does not open a route that is not public', () => {
    class Routes {
      marked(): void {}
    }
    Reflect.defineMetadata(SKIP_ORIGIN_CHECK, true, Routes.prototype.marked);
    const guard = new OriginGuard({ webUrl: 'https://app.example' } as Config, new Reflector());
    expect(() => guard.canActivate(ctx(Routes.prototype.marked))).toThrow(ApiError);
  });
});
