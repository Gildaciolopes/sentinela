/**
 * Tenant safety net. The application Prisma client is wrapped by an extension that refuses any
 * query on a tenant-owned model that does not carry a `tenantId` condition, so a forgotten filter
 * fails loudly instead of returning another tenant's rows. The decision is a pure function so it
 * can be tested without a database.
 *
 * What this does NOT cover (by design, see docs/architecture.md): raw SQL (`$queryRaw`), nested
 * writes through relations, and the system client. Reviews and the isolation suites cover those.
 */

/** Models whose rows belong to a tenant. Tenant (the root), Session, Account and Verification are not listed. */
export const TENANT_MODELS: ReadonlySet<string> = new Set([
  'Site',
  'SiteAssignment',
  'Employee',
  'EmployeeSite',
  'Invitation',
  'AuditLog',
  'User',
  'Device',
  'DeviceConfig',
  'DeviceConfigHistory',
  'Reading',
  'AlarmEvent',
  'Alarm',
  'AckToken',
  'Notification',
  'AiDiagnosis',
  'WeeklyReport',
  'AiQuestion',
  'AiUsage',
  'AiBatchItem',
  'Subscription',
  'SiteAllocation',
  'Invoice',
  'SupportRequest',
  'BillingHelp',
]);

export class TenantScopeError extends Error {
  constructor(
    readonly model: string,
    readonly operation: string,
    readonly reason: string,
  ) {
    super(`Unscoped ${operation} on ${model}: ${reason}`);
    this.name = 'TenantScopeError';
  }
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A tenantId condition that actually filters: a non-empty string, `{ equals: string }`, or `{ in: [...] }`. */
function isTenantCondition(value: unknown): boolean {
  if (typeof value === 'string') return value.length > 0;
  if (!isRecord(value)) return false;
  if (typeof value['equals'] === 'string' && value['equals'].length > 0) return true;
  return Array.isArray(value['in']) && value['in'].every((v) => typeof v === 'string');
}

/**
 * True when `where` restricts `tenantId`: as a top-level key, inside a top-level `AND`
 * (array or object, recursively), or inside a compound unique key such as `tenantId_id`.
 * `OR` and `NOT` never count: they can widen the result.
 */
export function whereHasTenant(where: unknown): boolean {
  if (!isRecord(where)) return false;
  if (isTenantCondition(where['tenantId'])) return true;
  for (const [key, value] of Object.entries(where)) {
    if (key.includes('tenantId') && key !== 'tenantId' && isRecord(value)) {
      if (isTenantCondition(value['tenantId'])) return true;
    }
  }
  const and = where['AND'];
  if (Array.isArray(and)) return and.some(whereHasTenant);
  if (isRecord(and)) return whereHasTenant(and);
  return false;
}

/** Create data must carry a plain string tenantId and no `tenant` relation (connect/create). */
function dataHasTenant(data: unknown): boolean {
  return (
    isRecord(data) &&
    typeof data['tenantId'] === 'string' &&
    data['tenantId'].length > 0 &&
    !('tenant' in data)
  );
}

const WHERE_OPERATIONS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'count',
  'aggregate',
  'groupBy',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'delete',
  'deleteMany',
  'upsert',
]);
const CREATE_OPERATIONS = new Set(['create', 'createMany', 'createManyAndReturn']);

/**
 * Throws {@link TenantScopeError} when the query on a tenant-owned model could touch rows of more
 * than one tenant. Unknown operations on tenant models are rejected (fail closed).
 */
export function checkTenantScope(model: string, operation: string, args: unknown): void {
  if (!TENANT_MODELS.has(model)) return;
  const a: Json = isRecord(args) ? args : {};

  if (WHERE_OPERATIONS.has(operation)) {
    if (!whereHasTenant(a['where'])) {
      throw new TenantScopeError(model, operation, 'where has no tenantId condition');
    }
    if (operation === 'upsert' && !dataHasTenant(a['create'])) {
      throw new TenantScopeError(model, operation, 'create data has no tenantId');
    }
  } else if (CREATE_OPERATIONS.has(operation)) {
    const data = a['data'];
    const rows = Array.isArray(data) ? data : [data];
    if (rows.length === 0 || !rows.every(dataHasTenant)) {
      throw new TenantScopeError(model, operation, 'data has no tenantId');
    }
    return;
  } else {
    throw new TenantScopeError(model, operation, 'operation not allowed on tenant-owned models');
  }

  // Moving a row to another tenant is never legitimate.
  for (const key of ['data', 'update'] as const) {
    const data = a[key];
    if (isRecord(data) && 'tenantId' in data && data['tenantId'] !== undefined) {
      throw new TenantScopeError(model, operation, 'tenantId cannot be changed');
    }
    // Relation form of the same move: `tenant: { connect | disconnect | update ... }`.
    if (isRecord(data) && 'tenant' in data && data['tenant'] !== undefined) {
      throw new TenantScopeError(model, operation, 'tenant relation cannot be changed');
    }
  }
}
