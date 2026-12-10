import { z } from 'zod';

/** Payloads may gain fields at the provider: every object is loose, only what we read is typed. */
export const WebhookEnvelopeSchema = z.looseObject({
  /** Unique per event; redeliveries repeat it. */
  id: z.string().min(1).max(120),
  event: z.string().min(1).max(120),
  dateCreated: z.string().max(40).nullish(),
});

const DateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const WebhookPaymentSchema = z.looseObject({
  id: z.string().min(1).max(120),
  subscription: z.string().max(120).nullish(),
  externalReference: z.string().max(200).nullish(),
  /** Reais, as a JSON number. */
  value: z.number().finite().min(0).nullish(),
  dueDate: DateOnly.nullish(),
  invoiceUrl: z.string().max(2000).nullish(),
});

export const WebhookSubscriptionSchema = z.looseObject({
  id: z.string().min(1).max(120),
  externalReference: z.string().max(200).nullish(),
});

export const WebhookBodySchema = WebhookEnvelopeSchema.extend({
  payment: WebhookPaymentSchema.optional(),
  subscription: WebhookSubscriptionSchema.optional(),
});
export type WebhookBody = z.infer<typeof WebhookBodySchema>;

export type EventKind =
  | 'payment_created'
  | 'payment_restored'
  | 'payment_updated'
  | 'payment_confirmed'
  | 'payment_received'
  | 'payment_overdue'
  | 'payment_deleted'
  | 'payment_refunded'
  | 'subscription_ended'
  | 'ignored';

const KIND_BY_EVENT: Readonly<Record<string, EventKind>> = {
  PAYMENT_CREATED: 'payment_created',
  PAYMENT_RESTORED: 'payment_restored',
  PAYMENT_UPDATED: 'payment_updated',
  PAYMENT_CONFIRMED: 'payment_confirmed',
  PAYMENT_RECEIVED: 'payment_received',
  PAYMENT_RECEIVED_IN_CASH: 'payment_received',
  PAYMENT_OVERDUE: 'payment_overdue',
  PAYMENT_DELETED: 'payment_deleted',
  PAYMENT_REFUNDED: 'payment_refunded',
  SUBSCRIPTION_INACTIVATED: 'subscription_ended',
  SUBSCRIPTION_DELETED: 'subscription_ended',
};

/** Unknown events (and the many we do not act on) are `ignored`: stored, marked processed. */
export const classifyEvent = (event: string): EventKind => KIND_BY_EVENT[event] ?? 'ignored';

const ASAAS_ZONE = 'America/Sao_Paulo';
const ZONE_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: ASAAS_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** The offset (ms, UTC minus local) of America/Sao_Paulo at the given instant. */
function zoneOffsetMs(at: number): number {
  const parts = Object.fromEntries(
    ZONE_FORMAT.formatToParts(new Date(at)).map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>;
  const local = Date.UTC(
    parts['year'] as number,
    (parts['month'] as number) - 1,
    parts['day'] as number,
    parts['hour'] as number,
    parts['minute'] as number,
    parts['second'] as number,
  );
  return local - Math.floor(at / 1000) * 1000;
}

/**
 * Provider event time as a UTC Date; a value that cannot be read is null (the caller then orders
 * by our own receive time, never mixing the two clocks).
 *
 * ASSUMPTION: Asaas documents `dateCreated` as `YYYY-MM-DD HH:mm:ss` with no offset. It is read
 * as America/Sao_Paulo local time (Asaas is Brazilian and its sandbox and production dashboards
 * show Brasilia time) and converted to UTC. If a payload carries an explicit offset or `Z`, that
 * wins. Only the ORDER of two events of one charge matters, so a wrong zone would shift all
 * events alike; mixing it with UTC receive times is what must never happen.
 */
export function eventTime(value: string | null | undefined): Date | null {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(value);
  if (m) {
    const wall = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
    // Two passes settle the offset around a zone change; São Paulo has none since 2019.
    let guess = wall - zoneOffsetMs(wall);
    guess = wall - zoneOffsetMs(guess);
    return new Date(guess);
  }
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t);
}
