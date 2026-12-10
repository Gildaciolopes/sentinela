import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ClaimDevice, DeviceSummary } from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { conflict, notFound } from '../common/api-error.js';
import { Throttle } from '../common/throttle.js';
import { PrismaService } from '../db/prisma.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { hashClaimCode, hashesEqual } from './credentials.js';
import { DevicesService } from './devices.service.js';
import { PoolGate } from './pool-gate.js';
import { ProvisionedInventory } from './provisioned-inventory.js';

/** Claim attempts per user per minute: a claim code is guessable only if guesses are cheap. */
export const CLAIM_PER_MINUTE = 20;

/** Compared when the device id is unknown, so a miss costs the same as a wrong code. */
const DUMMY_HASH = createHash('sha256').update('sentinela-no-such-device').digest('hex');

class AlreadyClaimed extends Error {}

/**
 * Claiming turns an inventory device into a tenant's Device in one of its sites. An unknown id, a
 * wrong code and a device claimed by another tenant are all the same 404, so the endpoint reveals
 * nothing about the inventory; only a device already claimed by the caller's own tenant says 409.
 * A claim also needs a free slot in the site's share of the device pool (409 POOL_FULL).
 */
@Injectable()
export class ClaimService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
    @Inject(ProvisionedInventory) private readonly inventory: ProvisionedInventory,
    @Inject(DevicesService) private readonly devices: DevicesService,
    @Inject(Throttle) private readonly throttle: Throttle,
    @Inject(PoolGate) private readonly pool: PoolGate,
  ) {}

  async claim(actor: Actor, input: ClaimDevice): Promise<DeviceSummary> {
    const tenantId = actor.tenantId;
    if (!tenantId) throw notFound();
    this.throttle.hit(`claim:${actor.userId}`, CLAIM_PER_MINUTE);
    // The site must be in the actor's scope: 404 for another tenant's, 403 for an unassigned one.
    const site = await this.policy.assertSiteAccess(actor, input.siteId);

    const provisioned = await this.inventory.findByDeviceId(input.deviceId);
    const codeMatches = hashesEqual(
      hashClaimCode(input.claimCode),
      provisioned?.claimCodeHash ?? DUMMY_HASH,
    );
    if (!provisioned || !codeMatches) throw notFound();
    if (provisioned.claimedAt) throw await this.alreadyClaimed(tenantId, provisioned.id);

    try {
      const device = await this.prisma.client.$transaction(async (tx) => {
        // The device pool: takes the tenant row lock, so two claims racing for the last slot of a
        // site cannot both pass. 409 POOL_FULL rolls everything back.
        await this.pool.assertSlot(tx, tenantId, site.id);
        // Conditional update: of two simultaneous claims exactly one flips claimedAt.
        const flipped = await tx.provisionedDevice.updateMany({
          where: { id: provisioned.id, claimedAt: null },
          data: { claimedAt: new Date() },
        });
        if (flipped.count === 0) throw new AlreadyClaimed();
        const created = await tx.device.create({
          data: {
            tenantId,
            siteId: site.id,
            provisionedId: provisioned.id,
            deviceId: provisioned.deviceId,
            name: input.name,
          },
          select: { id: true },
        });
        await writeAudit(
          tx,
          auditAs(actor, {
            action: 'device.claim',
            entityType: 'Device',
            entityId: created.id,
            data: { deviceId: provisioned.deviceId, siteId: site.id, name: input.name },
          }),
        );
        return created;
      });
      return await this.devices.summary(tenantId, device.id);
    } catch (error) {
      if (error instanceof AlreadyClaimed)
        throw await this.alreadyClaimed(tenantId, provisioned.id);
      throw error;
    }
  }

  /** 409 when this tenant holds the device, otherwise the same 404 as a wrong code. */
  private async alreadyClaimed(tenantId: string, provisionedId: string) {
    const mine = await this.prisma.client.device.findFirst({
      where: { tenantId, provisionedId },
      select: { id: true },
    });
    return mine ? conflict('This device is already claimed in your account') : notFound();
  }
}
