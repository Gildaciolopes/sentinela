import { createHash, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ApiError } from '../common/api-error.js';
import { parse } from '../common/parse.js';
import { CONFIG, type Config } from '../config.js';
import { BillingPlatformStore } from './billing-platform.store.js';
import { BillingQueueProducer } from './queue.js';
import { WebhookEnvelopeSchema } from './webhook-payload.js';

/**
 * Constant-time check of the shared secret. Both sides are hashed first, so the comparison is
 * over equal-length digests whatever the header held (no length leak, no early exit). An unset
 * token refuses everything: the endpoint fails closed.
 */
export function tokenMatches(expected: string | undefined, given: string | undefined): boolean {
  const digest = (v: string): Buffer => createHash('sha256').update(v).digest();
  const a = digest(given ?? '');
  const b = digest(expected ?? '');
  const equal = timingSafeEqual(a, b);
  return Boolean(expected) && equal;
}

export interface IngestResult {
  duplicate: boolean;
  eventId: string;
}

/**
 * Webhook intake: authenticate, store the event BEFORE anything else, hand it to the queue, answer.
 * Nothing here applies a payment: that is the worker's job, so the response is fast and a crash
 * after the INSERT loses nothing (the stale-event sweep re-queues it).
 */
@Injectable()
export class WebhookService {
  private readonly logger = new Logger('BillingWebhook');

  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(BillingPlatformStore) private readonly store: BillingPlatformStore,
    @Inject(BillingQueueProducer) private readonly queue: BillingQueueProducer,
  ) {}

  /** The public endpoint. Wrong, missing or unset token: the same 401, no detail. */
  async receive(token: string | undefined, body: unknown): Promise<IngestResult> {
    if (!tokenMatches(this.config.billing.webhookToken, token)) {
      throw new ApiError('UNAUTHENTICATED', 'Invalid webhook token');
    }
    return this.ingest(body);
  }

  /**
   * After authentication (and for the fake provider's test endpoint). A redelivery of an event
   * that was stored but never processed is queued again; one that was processed is a no-op.
   */
  async ingest(body: unknown): Promise<IngestResult> {
    const envelope = parse(WebhookEnvelopeSchema, body);
    const { event, created } = await this.store.saveEvent({
      provider: this.config.billing.provider,
      providerEventId: envelope.id,
      type: envelope.event,
      payload: body,
    });
    if (!created && event.processedAt) return { duplicate: true, eventId: event.id };
    try {
      await this.queue.enqueue(event.id);
    } catch (error) {
      // The event is stored; a non-2xx makes the provider redeliver, which queues it again.
      this.logger.error(
        `event ${event.id} stored but not queued: ${error instanceof Error ? error.message : 'error'}`,
      );
      throw error;
    }
    return { duplicate: !created, eventId: event.id };
  }
}
