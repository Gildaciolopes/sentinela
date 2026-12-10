import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/api-error.js';
import type { AppTx } from '../db/clients.js';

export const POOL_FULL = 'POOL_FULL';

/** The statuses whose pool is the subscription's `quantity` split into site allocations. */
const SUBSCRIBED: ReadonlySet<string> = new Set(['PENDING', 'ACTIVE', 'OVERDUE']);

/**
 * Until the first charge is paid (status PENDING) the claimable pool is capped at
 * `max(pilotDevicePool, PENDING_POOL_FLOOR)`: a quantity that was never paid for must not unlock
 * an unlimited pool. OVERDUE is not capped (alarms never stop for a customer that has paid).
 */
export const PENDING_POOL_FLOOR = 3;

export interface PoolInput {
  /** NONE when the tenant has no subscription row. */
  status: 'NONE' | 'PENDING' | 'ACTIVE' | 'OVERDUE' | 'CANCELED';
  quantity: number;
  /** Set by PLATFORM; the pool of a tenant without a paid subscription. */
  pilotDevicePool: number;
  /** Devices allocated to the target site (0 when it has no allocation). */
  siteAllocation: number;
  claimedInSite: number;
  claimedTotal: number;
}

export type PoolDecision = { ok: true } | { ok: false; message: string };

/**
 * Whether one more device may be claimed in the target site. Pure: the data comes from the
 * caller, which reads it under a tenant row lock. OVERDUE still claims (only a CANCELED tenant
 * loses the paid pool, and then the pilot pool applies); PENDING is capped, see
 * {@link PENDING_POOL_FLOOR}.
 */
export function poolDecision(i: PoolInput): PoolDecision {
  if (SUBSCRIBED.has(i.status)) {
    if (i.claimedInSite >= i.siteAllocation) {
      return {
        ok: false,
        message:
          i.siteAllocation === 0
            ? `${POOL_FULL}: this site has no devices allocated. Allocate devices to it in your plan first.`
            : `${POOL_FULL}: this site's ${i.siteAllocation} allocated devices are all in use. Move a device from another site or increase your plan.`,
      };
    }
    const pool =
      i.status === 'PENDING'
        ? Math.min(i.quantity, Math.max(i.pilotDevicePool, PENDING_POOL_FLOOR))
        : i.quantity;
    if (i.claimedTotal >= pool) {
      return {
        ok: false,
        message:
          pool < i.quantity
            ? `${POOL_FULL}: ${pool} devices can be used until your first payment is confirmed. Pay the first invoice to use all ${i.quantity} devices of your plan.`
            : `${POOL_FULL}: all ${i.quantity} devices of your plan are in use. Increase your plan to add more.`,
      };
    }
    return { ok: true };
  }
  // NONE or CANCELED: the pilot pool, no allocations needed.
  if (i.claimedTotal >= i.pilotDevicePool) {
    return {
      ok: false,
      message: `${POOL_FULL}: no free device slots. Subscribe to a plan to add devices.`,
    };
  }
  return { ok: true };
}

/**
 * Serialises everything that changes or consumes a tenant's device pool (claims, quantity,
 * allocations, scheduled decreases) with a row lock on the tenant, held until the transaction
 * ends. Raw SQL by necessity (Prisma has no `FOR UPDATE`); it names the tenant explicitly.
 */
export async function lockTenant(tx: Pick<AppTx, '$queryRaw'>, tenantId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Tenant" WHERE "id" = ${tenantId} FOR UPDATE`;
}

@Injectable()
export class PoolGate {
  /**
   * Call inside the claim transaction, before the device row is created. Takes the tenant lock,
   * reads the pool and throws 409 POOL_FULL when no slot is free in the target site.
   */
  async assertSlot(tx: AppTx, tenantId: string, siteId: string): Promise<void> {
    await lockTenant(tx, tenantId);
    // One after the other: an interactive transaction is a single connection.
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { pilotDevicePool: true },
    });
    const sub = await tx.subscription.findFirst({
      where: { tenantId },
      select: { status: true, quantity: true, providerSubscriptionId: true },
    });
    const allocation = await tx.siteAllocation.findFirst({
      where: { tenantId, siteId },
      select: { devices: true },
    });
    const claimedInSite = await tx.device.count({ where: { tenantId, siteId } });
    const claimedTotal = await tx.device.count({ where: { tenantId } });
    const decision = poolDecision({
      // A reserved row (checkout in flight, no gateway ids yet) is not a subscription: the pilot
      // pool still applies until the checkout finishes.
      status: sub && sub.providerSubscriptionId !== null ? sub.status : 'NONE',
      quantity: sub?.quantity ?? 0,
      pilotDevicePool: tenant?.pilotDevicePool ?? 0,
      siteAllocation: allocation?.devices ?? 0,
      claimedInSite,
      claimedTotal,
    });
    if (!decision.ok) throw new ApiError('POOL_FULL', decision.message);
  }
}
