import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import {
  CreateTenantSchema,
  TenantListSchema,
  TenantSummarySchema,
  UpdateTenantSchema,
  type TenantSummary,
} from '@sentinela/schemas';
import { type Actor, CurrentActor, RequirePermission } from '../auth/actor.js';
import { parse } from '../common/parse.js';
import { PlatformService } from './platform.service.js';

/** Optional: defaults to the e-mail of the tenant's latest owner invitation. */
const OwnerInvitationSchema = z.object({ ownerEmail: z.email().toLowerCase().optional() });

@Controller('platform/tenants')
export class PlatformController {
  constructor(@Inject(PlatformService) private readonly platform: PlatformService) {}

  @Get()
  @RequirePermission('tenant:read')
  async list(@CurrentActor() actor: Actor): Promise<{ tenants: TenantSummary[] }> {
    return TenantListSchema.parse({ tenants: await this.platform.list(actor) });
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('tenant:manage')
  async create(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<TenantSummary> {
    return TenantSummarySchema.parse(
      await this.platform.create(actor, parse(CreateTenantSchema, body)),
    );
  }

  @Post(':id/owner-invitation')
  @HttpCode(201)
  @RequirePermission('tenant:manage')
  async ownerInvitation(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<{ invitationId: string }> {
    const { ownerEmail } = parse(OwnerInvitationSchema, body ?? {});
    return this.platform.ownerInvitation(actor, id, ownerEmail);
  }

  @Patch(':id')
  @RequirePermission('tenant:manage')
  async setStatus(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<TenantSummary> {
    const { status } = parse(UpdateTenantSchema, body);
    return TenantSummarySchema.parse(await this.platform.setStatus(actor, id, status));
  }
}
