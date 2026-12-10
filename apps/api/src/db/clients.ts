import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { checkTenantScope } from './tenant-scope.js';

/** Unwrapped client. Only the allow-listed modules may hold one (see test/system-client-usage). */
export function createSystemClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
}

/** The application client: every tenant-owned query goes through {@link checkTenantScope}. */
export function createAppClient(databaseUrl: string) {
  return createSystemClient(databaseUrl).$extends({
    name: 'tenant-scope',
    query: {
      $allModels: {
        $allOperations({ model, operation, args, query }) {
          checkTenantScope(model, operation, args);
          return query(args);
        },
      },
    },
  });
}

export type AppClient = ReturnType<typeof createAppClient>;
export type { PrismaClient };
