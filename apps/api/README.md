# apps/api

NestJS API for Sentinela (ESM, Express platform, Prisma on PostgreSQL). Later phases add the BullMQ
workers, MQTT ingest, alarms and notifications, AI diagnosis (Anthropic SDK in a worker) and PDF
reports.

## What exists now

- `GET /health`: unauthenticated status of the three dependencies, validated against
  `SystemStatusSchema` from `@sentinela/schemas` before it is sent.
  - `postgres`: `SELECT 1` through a `pg` pool.
  - `redis`: `PING` through ioredis.
  - `mqtt`: one long-lived client; latency is a QoS 1 publish to `sentinela/health/<instanceId>`
    awaited until PUBACK.
  - Each check has a 1.5 s timeout and runs in parallel. A failed check reports `state: "down"`,
    `latencyMs: null` and a coarse `error` reason (`timeout`, `connection refused`, `host not found`, `authentication failed`, `not connected`, `unavailable`); the detail goes to the server log only.
  - HTTP 200 when everything is up, 503 when degraded; the body is the status in both cases.
- The API starts and serves `/health` even when every dependency is down, and recovers on its own
  when they come back (clients reconnect in the background).
- Accounts and multitenancy (below): sign-in, tenants, sites, users, invitations, employees,
  platform operations, all under `/api`.
- Graceful shutdown on SIGTERM/SIGINT.

## Accounts and multitenancy

Routes, status codes and the permission matrix are listed in `docs/architecture.md`
(Multitenancy and permissions); request and response bodies are zod schemas in
`packages/schemas` (`src/accounts.ts`, `src/permissions.ts`) and are validated on the way in and
out. Errors always look like `{ "statusCode": 404, "code": "NOT_FOUND", "message": "..." }`
(`UNAUTHENTICATED`, `FORBIDDEN`, `TENANT_INACTIVE`, `NOT_FOUND`, `CONFLICT`, `VALIDATION`, `RATE_LIMITED`).

| Module          | Routes                                                                              |
| --------------- | ----------------------------------------------------------------------------------- |
| `auth`          | Better Auth at `/api/auth/*`; `SessionGuard`, `TenantStatusGuard`, `PermissionGuard` |
| `me`            | `GET /api/me`                                                                       |
| `sites`         | `GET/POST /api/sites`, `GET/PATCH/DELETE /api/sites/:id`                            |
| `users`         | `GET /api/users`, `PATCH /api/users/:id`                                            |
| `invitations`   | `GET/POST /api/invitations`, `POST /api/invitations/:id/resend` (OWNER, pending only, new token and expiry), `DELETE /api/invitations/:id`, public `lookup`, `accept` |
| `employees`     | `GET/POST /api/employees`, `PATCH/DELETE /api/employees/:id`                        |
| `platform`      | `GET/POST /api/platform/tenants`, `PATCH /api/platform/tenants/:id`, `POST /api/platform/tenants/:id/owner-invitation` (create or re-send; 409 once an OWNER exists) (PLATFORM only) |
| `policy`        | `PolicyService`: `scope*()` filters and `assert*()` checks                          |
| `db`            | `PrismaService` (scoped) and `SystemPrismaService` (unscoped), `checkTenantScope`   |
| `notifications` | SMTP mailer (invitation e-mail, pt-BR with an English line)                         |
| `audit`         | `writeAudit`, called inside every mutation's transaction                            |

### Auth flow

1. `POST /api/auth/sign-in/email` with `{ email, password }` and an `Origin` equal to `WEB_URL`
   sets an HttpOnly session cookie. Sign-up is disabled; accounts come from invitations or the seed.
2. Every other request goes through the global `SessionGuard`: it validates the cookie with
   Better Auth, reloads the user (role, tenant, tenant status, site assignments) from the database
   and sets `req.actor`. No role or tenant is ever read from the session payload or the request.
3. `PermissionGuard` checks `@RequirePermission(...)` against `can(role, permission)` from
   `@sentinela/schemas`. A route without `@RequirePermission`, `@AnyAuthenticated` or `@Public`
   is denied; a test enforces that every handler is annotated.
4. `TenantStatusGuard` answers `403 TENANT_INACTIVE` for suspended or canceled tenants (except
   `/api/me`).
5. Services scope every query with `PolicyService.scope*()` or `assertSiteAccess` /
   `assertSitesInScope`: another tenant's id is `404`, a same-tenant site outside an admin's
   assignments is `403`.

### Tenant safety net

`PrismaService.client` is the application client. A Prisma client extension runs
`checkTenantScope(model, operation, args)` before every query; for `Site`, `SiteAssignment`,
`Employee`, `EmployeeSite`, `Invitation`, `AuditLog` and `User` it throws `TenantScopeError` unless
`where` restricts `tenantId` (top level or inside `AND`), `findUnique` carries `tenantId`, and
creates carry `tenantId`. Changing a row's `tenantId` is refused. Raw SQL is not covered.

`SystemPrismaService` is the unscoped escape hatch. `test/system-client-usage.test.ts` fails if a
file outside its allow-list imports it, so a new use is a visible, reviewed change. Every use
carries a `SYSTEM CLIENT` comment saying why.

### Invitations

Token: 32 random bytes, base64url, only its SHA-256 is stored, valid 7 days, single use (a
conditional update burns it inside the accepting transaction). The e-mail link is
`${WEB_URL}/invite?token=...`. Accepting creates the user with a Better Auth credential account
(the same scrypt hash Better Auth checks at sign-in), the site assignments and an audit row.

## Environment

| Variable             | Default                                   | Notes                                                  |
| -------------------- | ----------------------------------------- | ------------------------------------------------------ |
| `PORT`               | `4000`                                    |                                                        |
| `DATABASE_URL`       | none                                      | e.g. `postgresql://user:pass@localhost:5432/db`        |
| `REDIS_URL`          | none                                      | e.g. `redis://localhost:6379`                          |
| `MQTT_URL`           | none                                      | e.g. `mqtt://localhost:1883`                           |
| `BETTER_AUTH_SECRET` | none                                      | at least 32 characters; `openssl rand -base64 48`      |
| `WEB_URL`            | none                                      | public origin of the web app, e.g. `http://localhost:3000`; the cookie is `Secure` only when it is `https` |
| `SMTP_HOST`          | none                                      | Mailpit in development and CI                          |
| `SMTP_PORT`          | none                                      | `1025` for Mailpit                                     |
| `MAIL_FROM`          | `Sentinela <no-reply@sentinela.local>`    |                                                        |
| `SEED_PASSWORD`      | `sentinela-dev-password`                  | seed only, development only                            |

Invalid or missing values stop the process at startup with a message that names the variables but
never prints their values. See `.env.example` at the repository root for local defaults.

## Database

Prisma 7 with the `pg` driver adapter. The schema is `prisma/schema.prisma`; migrations are in
`prisma/migrations` and are applied by `prisma migrate deploy` in the container entrypoint. The
client is generated into `src/generated/prisma` (git-ignored) by `pnpm generate`, which `build`,
`typecheck`, `test` and `dev` run first.

```bash
DATABASE_URL=postgresql://sentinela:sentinela-dev@localhost:5432/sentinela \
  pnpm --filter @sentinela/api migrate:dev -- --name <change>   # create and apply a migration
```

## Seed

`make seed` (stack running) loads two tenants for development and tests, idempotently, and refuses
`NODE_ENV=production`:

- Panificadora Fresh: sites Padaria Centro, Padaria Jardins, Padaria Fábrica; `owner@fresh.example`
  (OWNER), `admin.centro@fresh.example` (ADMIN: Centro and Jardins), `admin.fabrica@fresh.example`
  (ADMIN: Fábrica); two employees per site, one shared by Centro and Jardins.
- Sorveteria Polar: site Loja Praia, `owner@polar.example` (OWNER), one employee.
- `platform@sentinela.example` (PLATFORM, no tenant).

All seeded users sign in with `SEED_PASSWORD` (default `sentinela-dev-password`).

## Run

```bash
pnpm install
pnpm --filter @sentinela/schemas build
pnpm --filter @sentinela/api dev         # watch mode (tsx)
pnpm --filter @sentinela/api build && pnpm --filter @sentinela/api start
pnpm --filter @sentinela/api test
```

Docker (build context is the repository root); the entrypoint runs `prisma migrate deploy`, then
starts the API:

```bash
docker build -f apps/api/Dockerfile -t sentinela-api:dev .
```

Compose wiring (Postgres, Redis, Mosquitto, Mailpit, API) lives in `infra/`; use `make up`.
