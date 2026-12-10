import { defineConfig } from 'prisma/config';

// `prisma generate` needs no database; migrate and deploy read DATABASE_URL.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: process.env['DATABASE_URL'] ?? 'postgresql://invalid:invalid@localhost:5432/invalid',
  },
});
