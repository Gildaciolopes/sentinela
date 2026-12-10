import { Controller, Get } from '@nestjs/common';
import { MeSchema, permissionsOf, type Me } from '@sentinela/schemas';
import { type Actor, AllowInactiveTenant, AnyAuthenticated, CurrentActor } from '../auth/actor.js';

@Controller('me')
export class MeController {
  /** Always answers for a signed-in user, even when the tenant is suspended (the UI needs the status). */
  @Get()
  @AnyAuthenticated()
  @AllowInactiveTenant()
  get(@CurrentActor() actor: Actor): Me {
    return MeSchema.parse({
      user: { id: actor.userId, name: actor.name, email: actor.email, role: actor.role },
      tenant: actor.tenant,
      permissions: [...permissionsOf(actor.role)],
      siteIds: actor.role === 'OWNER' ? 'all' : [...actor.siteIds],
    });
  }
}
