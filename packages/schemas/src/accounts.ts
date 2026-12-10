import { z } from 'zod';
import { PERMISSIONS, ROLES, TENANT_ROLES } from './permissions.js';

/** Request and response bodies of the accounts API (see docs/architecture.md). */

export const RoleSchema = z.enum(ROLES);
export const TenantRoleSchema = z.enum(TENANT_ROLES);
export const PermissionSchema = z.enum(PERMISSIONS);
export const TenantStatusSchema = z.enum(['ACTIVE', 'SUSPENDED', 'CANCELED']);
export type TenantStatus = z.infer<typeof TenantStatusSchema>;

const id = z.string().min(1).max(64);
const name = z.string().trim().min(1).max(120);
const email = z
  .email()
  .max(254)
  .transform((e) => e.toLowerCase());
const isoDate = z.iso.datetime();

export const ErrorCodeSchema = z.enum([
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'TENANT_INACTIVE',
  'NOT_FOUND',
  'CONFLICT',
  'VALIDATION',
  'POOL_FULL',
  'RATE_LIMITED',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;
/** One validation problem: dotted field path (`message`, `items.0.name`) and a generic message. */
export const ApiErrorIssueSchema = z.object({ path: z.string(), message: z.string() });
export type ApiErrorIssue = z.infer<typeof ApiErrorIssueSchema>;
export const ApiErrorSchema = z.object({
  statusCode: z.number().int(),
  code: ErrorCodeSchema,
  message: z.string(),
  /** Only on VALIDATION (422). Paths and messages, never the submitted values. */
  issues: z.array(ApiErrorIssueSchema).optional(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

// --- me ---------------------------------------------------------------------------------------

export const MeSchema = z.object({
  user: z.object({ id, name: z.string(), email: z.string(), role: RoleSchema }),
  tenant: z
    .object({ id, name: z.string(), slug: z.string(), status: TenantStatusSchema })
    .nullable(),
  permissions: z.array(PermissionSchema),
  siteIds: z.union([z.array(id), z.literal('all')]),
});
export type Me = z.infer<typeof MeSchema>;

// --- sites ------------------------------------------------------------------------------------

/** IANA time zone, e.g. America/Sao_Paulo. */
const timezone = z
  .string()
  .min(1)
  .max(64)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'unknown time zone');

export const SiteSchema = z.object({
  id,
  name: z.string(),
  timezone: z.string(),
  createdAt: isoDate,
});
export type Site = z.infer<typeof SiteSchema>;

const PersonSchema = z.object({ id, name: z.string(), email: z.string() });

export const SiteDetailSchema = SiteSchema.extend({
  employees: z.array(PersonSchema),
  admins: z.array(PersonSchema),
});
export type SiteDetail = z.infer<typeof SiteDetailSchema>;

export const SiteListSchema = z.object({ sites: z.array(SiteSchema) });
export const CreateSiteSchema = z.object({ name, timezone: timezone.optional() });
export type CreateSite = z.infer<typeof CreateSiteSchema>;
export const UpdateSiteSchema = z
  .object({ name: name.optional(), timezone: timezone.optional() })
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');
export type UpdateSite = z.infer<typeof UpdateSiteSchema>;

// --- users and invitations --------------------------------------------------------------------

export const UserSummarySchema = z.object({
  id,
  name: z.string(),
  email: z.string(),
  role: RoleSchema,
  active: z.boolean(),
  siteIds: z.array(id),
});
export type UserSummary = z.infer<typeof UserSummarySchema>;
export const UserListSchema = z.object({ users: z.array(UserSummarySchema) });
export const UpdateUserSchema = z
  .object({ siteIds: z.array(id).max(200).optional(), active: z.boolean().optional() })
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');
export type UpdateUser = z.infer<typeof UpdateUserSchema>;

export const CreateInvitationSchema = z
  .object({ email, role: TenantRoleSchema, siteIds: z.array(id).max(200).default([]) })
  .refine((b) => b.role !== 'ADMIN' || b.siteIds.length > 0, {
    message: 'an ADMIN needs at least one site',
    path: ['siteIds'],
  });
export type CreateInvitation = z.infer<typeof CreateInvitationSchema>;

export const InvitationSchema = z.object({
  id,
  email: z.string(),
  role: TenantRoleSchema,
  siteIds: z.array(id),
  expiresAt: isoDate,
});
export type Invitation = z.infer<typeof InvitationSchema>;
export const InvitationListSchema = z.object({ invitations: z.array(InvitationSchema) });

export const InvitationLookupSchema = z.object({
  email: z.string(),
  tenantName: z.string(),
  role: TenantRoleSchema,
});
export type InvitationLookup = z.infer<typeof InvitationLookupSchema>;

export const PASSWORD_MIN_LENGTH = 12;
export const AcceptInvitationSchema = z.object({
  token: z.string().min(16).max(128),
  name,
  password: z.string().min(PASSWORD_MIN_LENGTH).max(128),
});
export type AcceptInvitation = z.infer<typeof AcceptInvitationSchema>;

// --- employees (contacts without login) -------------------------------------------------------

export const EmployeeSchema = z.object({
  id,
  name: z.string(),
  email: z.string(),
  siteIds: z.array(id),
});
export type Employee = z.infer<typeof EmployeeSchema>;
export const EmployeeListSchema = z.object({ employees: z.array(EmployeeSchema) });
export const CreateEmployeeSchema = z.object({
  name,
  email,
  siteIds: z.array(id).min(1).max(200),
});
export type CreateEmployee = z.infer<typeof CreateEmployeeSchema>;
export const UpdateEmployeeSchema = z
  .object({
    name: name.optional(),
    email: email.optional(),
    siteIds: z.array(id).max(200).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');
export type UpdateEmployee = z.infer<typeof UpdateEmployeeSchema>;

// --- platform ---------------------------------------------------------------------------------

export const TenantSummarySchema = z.object({
  id,
  name: z.string(),
  slug: z.string(),
  status: TenantStatusSchema,
  createdAt: isoDate,
  siteCount: z.number().int().nonnegative(),
  userCount: z.number().int().nonnegative(),
});
export type TenantSummary = z.infer<typeof TenantSummarySchema>;
export const TenantListSchema = z.object({ tenants: z.array(TenantSummarySchema) });
export const CreateTenantSchema = z.object({
  name,
  slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/),
  ownerEmail: email,
});
export type CreateTenant = z.infer<typeof CreateTenantSchema>;
export const UpdateTenantSchema = z.object({ status: TenantStatusSchema });
export type UpdateTenant = z.infer<typeof UpdateTenantSchema>;
