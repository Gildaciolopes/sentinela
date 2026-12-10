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
  PAYMENT_RESTORED: 'payment_created',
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

/** Provider event time as a Date; a value that cannot be read is null (the caller falls back). */
export function eventTime(value: string | null | undefined): Date | null {
  if (!value) return null;
  // Asaas writes "YYYY-MM-DD HH:mm:ss" without a zone; a consistent reading is all ordering needs.
  const iso = /^\d{4}-\d{2}-\d{2} \d/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : new Date(t);
}
