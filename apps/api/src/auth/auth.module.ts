import { Global, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ApiExceptionFilter } from '../common/api-exception.filter.js';
import { CONFIG, type Config } from '../config.js';
import { SystemPrismaService } from '../db/system-prisma.service.js';
import { AUTH, createAuth } from './auth.js';
import { PermissionGuard, TenantStatusGuard } from './guards.js';
import { SessionGuard } from './session.guard.js';

@Global()
@Module({
  providers: [
    {
      provide: AUTH,
      // SYSTEM CLIENT: the Better Auth adapter reads/writes its own tables before any tenant is known.
      useFactory: (config: Config, system: SystemPrismaService) =>
        createAuth(system.client, config),
      inject: [CONFIG, SystemPrismaService],
    },
    // Order matters: session first, then tenant status, then permission.
    { provide: APP_GUARD, useClass: SessionGuard },
    { provide: APP_GUARD, useClass: TenantStatusGuard },
    { provide: APP_GUARD, useClass: PermissionGuard },
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
  ],
  exports: [AUTH],
})
export class AuthModule {}
