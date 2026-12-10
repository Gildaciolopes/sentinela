/**
 * Role → permission matrix, shared by the API guards and the web UI. Adding a role (a read-only
 * site supervisor, an external technician) means adding a row here, not rewriting checks.
 * Site-level scope (which sites an ADMIN reaches) is enforced by the API policy service.
 */
export const ROLES = ['OWNER', 'ADMIN', 'PLATFORM'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'site:read',
  'site:create',
  'site:update',
  'site:delete',
  'user:read',
  'user:invite',
  'user:update',
  'employee:read',
  'employee:manage',
  'device:read',
  'device:configure',
  'device:claim',
  'alarm:read',
  'alarm:ack',
  'threshold:configure',
  'report:read',
  'billing:manage',
  'audit:read',
  'tenant:read',
  'tenant:manage',
  'platform:audit',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const SITE_OPERATIONS: readonly Permission[] = [
  'site:read',
  'site:update',
  'employee:read',
  'employee:manage',
  'device:read',
  'device:configure',
  'device:claim',
  'alarm:read',
  'alarm:ack',
  'threshold:configure',
  'report:read',
];

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  OWNER: [
    ...SITE_OPERATIONS,
    'site:create',
    'site:delete',
    'user:read',
    'user:invite',
    'user:update',
    'billing:manage',
    'audit:read',
  ],
  ADMIN: SITE_OPERATIONS,
  PLATFORM: ['tenant:read', 'tenant:manage', 'platform:audit'],
};

export function permissionsOf(role: Role): readonly Permission[] {
  return ROLE_PERMISSIONS[role];
}

export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** Roles that belong to a tenant (PLATFORM has no tenant). */
export const TENANT_ROLES = ['OWNER', 'ADMIN'] as const satisfies readonly Role[];
export type TenantRole = (typeof TENANT_ROLES)[number];
