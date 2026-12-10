import { conflict, notFound, validation } from '../common/api-error.js';

export interface AllocationRequest {
  /** Devices of the pool being allocated (the subscription quantity). */
  quantity: number;
  requested: readonly { siteId: string; devices: number }[];
  /** Every site of the tenant. */
  tenantSiteIds: ReadonlySet<string>;
  /** Devices already claimed per site (sites with none may be absent). */
  claimedBySite: ReadonlyMap<string, number>;
}

/**
 * The allocation rules, in the order their errors matter: a site that is not the tenant's is 404,
 * a site listed twice is 422, and both a sum above the pool and an allocation below what a site
 * already claimed are 409 (the request conflicts with the current plan: change the quantity or
 * release devices first). Returns the allocation per site; a site that is not listed has
 * none, and the request is the whole truth (it replaces the previous allocations).
 */
export function checkAllocations(i: AllocationRequest): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of i.requested) {
    if (!i.tenantSiteIds.has(r.siteId)) throw notFound('Site not found');
    if (out.has(r.siteId))
      throw validation('A site can appear only once', [
        { path: 'allocations', message: 'duplicate site' },
      ]);
    out.set(r.siteId, r.devices);
  }
  const sum = [...out.values()].reduce((n, d) => n + d, 0);
  if (sum > i.quantity) {
    throw conflict(`The allocations add up to ${sum}, above the ${i.quantity} devices of the plan`);
  }
  for (const [siteId, claimed] of i.claimedBySite) {
    if (claimed > (out.get(siteId) ?? 0)) {
      throw conflict(
        `A site already has ${claimed} claimed devices; its allocation cannot be lower than that`,
      );
    }
  }
  return out;
}

/** Quantity changes: the pool can never go below the devices already claimed. */
export function checkDecrease(newQuantity: number, claimedTotal: number): void {
  if (newQuantity < claimedTotal) {
    throw conflict(
      `${claimedTotal} devices are claimed; release devices before lowering the plan to ${newQuantity}`,
    );
  }
}
