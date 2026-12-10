import { z } from 'zod';

/** Public website forms (waitlist and contact). Platform data, not tenant data. */

export const BUSINESS_TYPES = [
  'bakery',
  'restaurant',
  'market',
  'butcher',
  'ice_cream',
  'pharmacy',
  'other',
] as const;
export const BusinessTypeSchema = z.enum(BUSINESS_TYPES);
export type BusinessType = z.infer<typeof BusinessTypeSchema>;

/** Bump when the consent text shown next to the forms changes. */
export const CONSENT_VERSION = '2026-12-10';

const name = z.string().trim().min(2).max(120);
const email = z
  .email()
  .max(254)
  .transform((e) => e.toLowerCase());
const locale = z.enum(['pt-BR', 'en']);
/** Hidden field real visitors never fill; a value means a bot. */
const honeypot = z.string().max(0).optional();

export const WaitlistRequestSchema = z.object({
  name,
  email,
  businessType: BusinessTypeSchema,
  units: z.number().int().min(1).max(500),
  city: z.string().trim().max(120).optional(),
  locale,
  consent: z.literal(true),
  consentVersion: z.literal(CONSENT_VERSION),
  website: honeypot,
});
export type WaitlistRequest = z.infer<typeof WaitlistRequestSchema>;

export const ContactRequestSchema = z.object({
  name,
  email,
  message: z.string().trim().min(10).max(4000),
  locale,
  consent: z.literal(true),
  consentVersion: z.literal(CONSENT_VERSION),
  website: honeypot,
});
export type ContactRequest = z.infer<typeof ContactRequestSchema>;

/** Same answer whether the address is new or already on the list (no enumeration). */
export const LeadAcceptedSchema = z.object({ ok: z.literal(true) });

export const LeadSchema = z.object({
  id: z.string(),
  kind: z.enum(['WAITLIST', 'CONTACT']),
  name: z.string(),
  email: z.string(),
  businessType: BusinessTypeSchema.nullable(),
  units: z.number().int().nullable(),
  city: z.string().nullable(),
  message: z.string().nullable(),
  locale: locale,
  createdAt: z.iso.datetime(),
});
export type Lead = z.infer<typeof LeadSchema>;
export const LeadListSchema = z.object({ leads: z.array(LeadSchema) });
