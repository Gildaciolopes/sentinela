import { z } from 'zod';

/** Plans, device pool, checkout and invoices (see docs/architecture.md, Billing). */

export const SubscriptionStatusSchema = z.enum([
  'NONE',
  'PENDING',
  'ACTIVE',
  'OVERDUE',
  'CANCELED',
]);
export type SubscriptionStatus = z.infer<typeof SubscriptionStatusSchema>;

export const PriceTierSchema = z.object({
  /** First device count this tier applies to (1-based, inclusive). */
  from: z.number().int().min(1),
  /** Last device count (inclusive); null = no upper bound. */
  to: z.number().int().min(1).nullable(),
  /** Price per device per month in BRL cents. */
  unitCents: z.number().int().min(0),
});
export type PriceTier = z.infer<typeof PriceTierSchema>;

export const PricingSchema = z.object({
  currency: z.literal('BRL'),
  tiers: z.array(PriceTierSchema).min(1),
  /** True while prices are illustrative (before validation with customers). */
  illustrative: z.boolean(),
});
export type Pricing = z.infer<typeof PricingSchema>;

/** Marginal tiers: each device is priced by the tier its position falls in. */
export function priceForDevices(tiers: readonly PriceTier[], devices: number): number {
  let total = 0;
  for (let n = 1; n <= devices; n += 1) {
    const tier = tiers.find((t) => n >= t.from && (t.to === null || n <= t.to));
    if (!tier) throw new Error(`no price tier for device ${n}`);
    total += tier.unitCents;
  }
  return total;
}

export const EQUIPMENT_KINDS = [
  'cold_room',
  'freezer',
  'display_fridge',
  'reach_in_fridge',
] as const;
export const EquipmentKindSchema = z.enum(EQUIPMENT_KINDS);
export type EquipmentKind = z.infer<typeof EquipmentKindSchema>;

/** Devices suggested per piece of equipment (one sensor unit each; documented in the UI). */
export const DEVICES_PER_EQUIPMENT: Readonly<Record<EquipmentKind, number>> = {
  cold_room: 1,
  freezer: 1,
  display_fridge: 1,
  reach_in_fridge: 1,
};

export const ConfiguratorSiteSchema = z.object({
  name: z.string().trim().min(1).max(120),
  equipment: z
    .array(z.object({ kind: EquipmentKindSchema, count: z.number().int().min(0).max(50) }))
    .max(10),
});
export const ConfiguratorRequestSchema = z.object({
  sites: z.array(ConfiguratorSiteSchema).min(1).max(50),
});
export type ConfiguratorRequest = z.infer<typeof ConfiguratorRequestSchema>;

export const QuoteSchema = z.object({
  devices: z.number().int().min(0),
  monthlyCents: z.number().int().min(0),
  perSite: z.array(z.object({ name: z.string(), devices: z.number().int() })),
  pricing: PricingSchema,
});
export type Quote = z.infer<typeof QuoteSchema>;

export const BillingTypeSchema = z.enum(['UNDEFINED', 'PIX', 'BOLETO', 'CREDIT_CARD']);
export const CheckoutRequestSchema = z.object({
  quantity: z.number().int().min(1).max(1000),
  /** Initial allocation by existing site id; must sum to ≤ quantity. */
  allocations: z.array(z.object({ siteId: z.string().min(1), devices: z.number().int().min(0) })),
  billingType: BillingTypeSchema.default('UNDEFINED'),
  /** Customer data for the payment provider. */
  customer: z.object({
    name: z.string().trim().min(2).max(120),
    cpfCnpj: z.string().regex(/^(\d{11}|\d{14})$/),
    email: z.email(),
  }),
});
export type CheckoutRequest = z.infer<typeof CheckoutRequestSchema>;

export const InvoiceStatusSchema = z.enum([
  'PENDING',
  'CONFIRMED',
  'RECEIVED',
  'OVERDUE',
  'REFUNDED',
  'CANCELED',
]);
export const InvoiceSchema = z.object({
  id: z.string(),
  dueDate: z.iso.date(),
  valueCents: z.number().int(),
  status: InvoiceStatusSchema,
  /** Provider payment page (Pix QR, boleto or card) — external link. */
  paymentUrl: z.url().nullable(),
  /** Per-site breakdown at invoice time. */
  perSite: z.array(z.object({ siteName: z.string(), devices: z.number().int() })),
});
export type Invoice = z.infer<typeof InvoiceSchema>;

export const SubscriptionViewSchema = z.object({
  status: SubscriptionStatusSchema,
  quantity: z.number().int().min(0),
  scheduledQuantity: z.number().int().nullable(),
  claimedDevices: z.number().int().min(0),
  /** The monthly amount at the CURRENT price list for `quantity`. */
  monthlyCents: z.number().int().min(0),
  /** What the gateway bills now (last confirmed); differs from `monthlyCents` after a price edit. */
  chargedCents: z.number().int().min(0).nullable().default(null),
  nextDueDate: z.iso.date().nullable(),
  allocations: z.array(
    z.object({
      siteId: z.string(),
      siteName: z.string(),
      devices: z.number().int(),
      claimed: z.number().int(),
    }),
  ),
  invoices: z.array(InvoiceSchema),
});
export type SubscriptionView = z.infer<typeof SubscriptionViewSchema>;

export const UpdateQuantitySchema = z.object({ quantity: z.number().int().min(1).max(1000) });
export const UpdateAllocationsSchema = z.object({
  allocations: z
    .array(z.object({ siteId: z.string().min(1), devices: z.number().int().min(0) }))
    .min(1),
});
export const SupportRequestSchema = z.object({
  subject: z.string().trim().min(3).max(160),
  message: z.string().trim().min(10).max(4000),
});
