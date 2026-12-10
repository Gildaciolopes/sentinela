import { Body, Controller, Get, Inject, Param, Patch } from '@nestjs/common';
import {
  UpdateUserSchema,
  UserListSchema,
  UserSummarySchema,
  type UserSummary,
} from '@sentinela/schemas';
import { type Actor, CurrentActor, RequirePermission } from '../auth/actor.js';
import { parse } from '../common/parse.js';
import { UsersService } from './users.service.js';

@Controller('users')
export class UsersController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @Get()
  @RequirePermission('user:read')
  async list(@CurrentActor() actor: Actor): Promise<{ users: UserSummary[] }> {
    return UserListSchema.parse({ users: await this.users.list(actor) });
  }

  @Patch(':id')
  @RequirePermission('user:update')
  async update(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<UserSummary> {
    return UserSummarySchema.parse(
      await this.users.update(actor, id, parse(UpdateUserSchema, body)),
    );
  }
}
