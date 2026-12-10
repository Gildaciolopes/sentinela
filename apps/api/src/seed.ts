/**
 * Development and test seed: `make seed` (runs `node dist/seed.js` inside the api container).
 * Idempotent (keyed by tenant slug, site name per tenant, user and employee e-mail) and it refuses
 * to run in production. Users are created with a Better Auth credential account, so they can sign
 * in through /api/auth/sign-in/email. The password comes from SEED_PASSWORD and is for local use only.
 */
import { randomBytes } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';
import { createSystemClient } from './db/clients.js';

const DEFAULT_PASSWORD = 'sentinela-dev-password';

interface SeedTenant {
  slug: string;
  name: string;
  sites: string[];
  users: { email: string; name: string; role: 'OWNER' | 'ADMIN'; sites: string[] }[];
  employees: { email: string; name: string; sites: string[] }[];
}

const TENANTS: SeedTenant[] = [
  {
    slug: 'panificadora-fresh',
    name: 'Panificadora Fresh',
    sites: ['Padaria Centro', 'Padaria Jardins', 'Padaria Fábrica'],
    users: [
      { email: 'owner@fresh.example', name: 'Marina Fresh', role: 'OWNER', sites: [] },
      {
        email: 'admin.centro@fresh.example',
        name: 'Carlos Centro',
        role: 'ADMIN',
        sites: ['Padaria Centro', 'Padaria Jardins'],
      },
      {
        email: 'admin.fabrica@fresh.example',
        name: 'Fabiana Fábrica',
        role: 'ADMIN',
        sites: ['Padaria Fábrica'],
      },
    ],
    employees: [
      {
        email: 'ana@fresh.example',
        name: 'Ana Souza',
        sites: ['Padaria Centro', 'Padaria Jardins'],
      },
      { email: 'bruno@fresh.example', name: 'Bruno Lima', sites: ['Padaria Centro'] },
      { email: 'carla@fresh.example', name: 'Carla Dias', sites: ['Padaria Jardins'] },
      { email: 'diego@fresh.example', name: 'Diego Alves', sites: ['Padaria Fábrica'] },
      { email: 'elisa@fresh.example', name: 'Elisa Nunes', sites: ['Padaria Fábrica'] },
    ],
  },
  {
    slug: 'sorveteria-polar',
    name: 'Sorveteria Polar',
    sites: ['Loja Praia'],
    users: [{ email: 'owner@polar.example', name: 'Paulo Polar', role: 'OWNER', sites: [] }],
    employees: [{ email: 'marcos@polar.example', name: 'Marcos Praia', sites: ['Loja Praia'] }],
  },
];

const newId = () => randomBytes(16).toString('hex');

async function main(): Promise<void> {
  if (process.env['NODE_ENV'] === 'production') {
    throw new Error('Refusing to seed: NODE_ENV=production');
  }
  const url = process.env['DATABASE_URL'];
  if (!url) throw new Error('DATABASE_URL is required');
  const password = process.env['SEED_PASSWORD'] ?? DEFAULT_PASSWORD;
  const passwordHash = await hashPassword(password);

  // SYSTEM CLIENT: the seed creates tenants, users and their data across tenants.
  const db = createSystemClient(url);
  try {
    const ensureUser = async (
      email: string,
      name: string,
      role: 'OWNER' | 'ADMIN' | 'PLATFORM',
      tenantId: string | null,
    ): Promise<string> => {
      const existing = await db.user.findUnique({ where: { email }, select: { id: true } });
      if (existing) return existing.id;
      const id = newId();
      await db.user.create({
        data: { id, name, email, emailVerified: true, tenantId, role, active: true },
      });
      await db.account.create({
        data: {
          id: newId(),
          accountId: id,
          providerId: 'credential',
          userId: id,
          password: passwordHash,
        },
      });
      return id;
    };

    for (const t of TENANTS) {
      const tenant = await db.tenant.upsert({
        where: { slug: t.slug },
        update: {},
        create: { slug: t.slug, name: t.name },
      });
      const siteIds = new Map<string, string>();
      for (const name of t.sites) {
        const found = await db.site.findFirst({ where: { tenantId: tenant.id, name } });
        const site = found ?? (await db.site.create({ data: { tenantId: tenant.id, name } }));
        siteIds.set(name, site.id);
      }
      const idOf = (name: string): string => {
        const id = siteIds.get(name);
        if (!id) throw new Error(`unknown seed site ${name}`);
        return id;
      };
      for (const u of t.users) {
        const userId = await ensureUser(u.email, u.name, u.role, tenant.id);
        if (u.sites.length > 0) {
          await db.siteAssignment.createMany({
            data: u.sites.map((s) => ({ userId, siteId: idOf(s), tenantId: tenant.id })),
            skipDuplicates: true,
          });
        }
      }
      for (const e of t.employees) {
        const employee = await db.employee.upsert({
          where: { tenantId_email: { tenantId: tenant.id, email: e.email } },
          update: {},
          create: { tenantId: tenant.id, email: e.email, name: e.name },
        });
        await db.employeeSite.createMany({
          data: e.sites.map((s) => ({
            tenantId: tenant.id,
            employeeId: employee.id,
            siteId: idOf(s),
          })),
          skipDuplicates: true,
        });
      }
      console.log(`seeded ${t.name} (${t.sites.length} sites)`);
    }
    await ensureUser('platform@sentinela.example', 'Plataforma Sentinela', 'PLATFORM', null);
    console.log('seeded platform@sentinela.example');
    console.log(
      `all seeded users sign in with SEED_PASSWORD (default "${DEFAULT_PASSWORD}"); dev only`,
    );
  } finally {
    await db.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
