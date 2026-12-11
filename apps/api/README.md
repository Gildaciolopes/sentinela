# apps/api

NestJS API for Sentinela (ESM, Express platform, Prisma on PostgreSQL) and its device ingestion
worker. Later phases add alarm notifications, AI diagnosis (Anthropic SDK in a worker) and PDF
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
- Device ingestion (below): per-device broker credentials, claim, readings, alarms, the ingestion
  worker and the silent device alarm.
- Alerts (below): recipients, notification pipeline, mail budget, acknowledgement (dashboard and
  signed e-mail link) and live alarm updates (SSE).
- AI diagnosis, weekly reports and machine questions (below): Claude in the worker only.
- Billing (below): plans, device pool, subscription, payment webhook; Asaas sandbox and a local fake.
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
| `leads`         | public `POST /api/public/waitlist` (double opt-in), `POST /api/public/waitlist/confirm`, `POST /api/public/contact` (honeypot `fax_only`, 5/min per IP or IPv6 /64 and 30/day per pseudonymised IP, consent version); PLATFORM `GET /api/platform/leads`, `GET /api/platform/leads.csv`, `DELETE /api/platform/leads?email=` (`tenant:manage`); daily retention job in the worker. Env: `LEADS_NOTIFY_EMAIL`, `LEADS_IP_SALT` (required in production) |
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
`Employee`, `EmployeeSite`, `Invitation`, `AuditLog`, `User`, `Device`, `Reading`, `AlarmEvent` and
`Alarm` it throws `TenantScopeError` unless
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

## Device ingestion

Design and data flow: `docs/architecture.md` (Device ingestion); wire protocol: `docs/protocol.md`.

| Module     | Routes                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| `devices`  | `GET /api/devices?siteId=`, `GET/PATCH /api/devices/:id`, `POST /api/devices/claim`, `GET /api/devices/:id/readings?from=&to=&limit=` |
| `alarms`   | `GET /api/alarms?state=open\|closed&siteId=&deviceId=&code=&limit=` (a `deviceId` is checked like any device: other tenant 404, out-of-scope 403), `GET /api/alarms/count?state=open` (`{ open }`, scoped), `GET /api/alarms/:id` (with its events) |
| `devices`  | `POST /api/platform/devices` (PLATFORM: provisions a device, returns the MQTT password and claim code once) |
| `sites`    | `GET /api/sites/:id` also lists the site's `devices`                                                     |

Permissions: `device:read`, `device:configure` (rename), `device:claim`, `alarm:read`; provisioning
needs `tenant:manage`. A device or alarm is reached through its site: another tenant's is `404`, one
in a site outside an ADMIN's assignments is `403`. Bodies and responses are the zod schemas in
`packages/schemas/src/devices.ts`.

- **Broker admin** (`BrokerAdminService`): creates, re-keys, disables and deletes device clients
  through the Mosquitto dynamic security plugin (`$CONTROL/dynamic-security/v1`) as the admin
  account, one short-lived connection per command, with a timeout. Device clients get the `device`
  role (ACL `%u`).
- **Provisioning order**: the broker client first, then the inventory row; if the row fails the
  broker client is deleted (or at least disabled). Only the SHA-256 of the claim code is stored.
- **Claim**: constant-time code comparison; unknown id, wrong code and claimed-by-another-tenant are
  an identical `404`, claimed by the same tenant is `409`; 20 attempts per user per minute.
- **Worker** (`src/worker.ts`, built to `dist/worker.js`, compose service `worker`, same image):
  MQTT as the `ingest` account with a persistent session (`clean: false`; the broker sets the client id to the
  username, so run one worker instance), QoS 1 on `sentinela/v1/d/+/up` and `.../status`.
  It stores readings, raw alarm events and the open/closed alarm state, acknowledges every valid
  alarm or anomaly event on the device's `down` topic, and runs the silent device check as a BullMQ repeatable
  job. It needs no HTTP or auth variables (SMTP only for alerts, see Alerts). Counters are logged every minute.
- **Silent device**: a claimed device not heard from for `DEVICE_SILENT_AFTER_S` gets a
  `DEVICE_SILENT` alarm; any later message closes it.
- **Anomaly events**: an `ANOMALY_EVENT` is stored like an alarm event (code `ANOMALY`, channel 0
  sound or 1 vibration, `value` = score, `threshold` = limit) and opens or closes an `ANOMALY` alarm
  per device and channel. It counts as risk rank 2, and the e-mails show
  `pontuação 7,42 (limite 4,00)`.
- **Alarm ordering**: events of a boot apply by event id. A clear older than the raise that opened
  the alarm is ignored; a raise that arrives after its clear is recorded as already closed.
- **Data**: `Device`, `Reading`, `AlarmEvent` and `Alarm` are tenant-owned (covered by the safety
  net, composite foreign keys to the site); `ProvisionedDevice` is the platform inventory. The
  migration adds a partial unique index (one open alarm per device, code and channel) that Prisma
  cannot express: keep it when creating later migrations with `migrate dev`.

```bash
node dist/worker.js        # ingestion worker (docker: command of the worker service)
```

## Dashboard data

| Route | Permission | Response |
|---|---|---|
| `GET /api/overview` | `site:read` | Sites in the actor's scope (ordered by risk, then name), each with its devices: the device summary plus `risk` (0 open TEMP_HIGH/TEMP_LOW/POWER_LOSS, 1 open DOOR_OPEN, 2 open PROBE_FAULT/DEVICE_SILENT/ANOMALY, 3 offline, 4 within 1.0 C of the high or the low limit, 5 normal; ranks 3 and up order by distance to the nearest known limit, then name. Limits are the probe 1 limits of the applied configuration while the device still reports that version and, otherwise, the thresholds of its latest TEMP_HIGH / TEMP_LOW alarm), `worstAlarm`, `highLimitC` and a `spark` of the last 6 h of the first probe (72 buckets of 5 min, min/avg/max in C, null where there is no valid reading). |
| `GET /api/devices/:id/series?range=6h\|24h\|7d` | `device:read` | One series per probe in use (`6h`: 5 min, `24h`: 15 min, `7d`: 1 h buckets, at most 200 points), `highLimitC`/`lowLimitC` and the alarm intervals overlapping the range (open ones end with `to: null`). Another tenant's device is 404, a device outside an ADMIN's sites is 403. |

`highLimitC`/`lowLimitC` come from the first probe's applied limits, while the device still reports
that applied version (a configuration without a low limit gives `lowLimitC: null`); desired values
that are pending or rejected are never used. Otherwise they fall back to the threshold of its latest
TEMP_HIGH/TEMP_LOW alarm, so they are null until it has raised one.
Buckets are computed in SQL (`date_bin`, aligned to the Unix epoch) by one query for all devices.
The limits lookup (latest TEMP_HIGH / TEMP_LOW threshold per device, one row per device and code) is raw SQL too. Both statements are raw SQL, which the tenant safety net does not cover: they live alone in
`src/devices/series.sql.ts`, always filters on `"tenantId"`, and a unit test checks the generated
text. The `(deviceId, receivedAt)` index on `Reading` serves these range scans.

## Remote threshold configuration

Flow and rules: `docs/architecture.md` (Remote threshold configuration); wire format in
`docs/protocol.md`. Code in `src/devices/device-config.service.ts` (API) and `src/ingest/config-*.ts`
(worker).

| Route | Permission | Response |
|---|---|---|
| `GET /api/devices/:id/config` | `device:read` | `{ desired, applied, lastResult, state, hasDoor }`: `desired` is the full configuration (per probe `highC`, `lowC` or null, `hysteresisC`, `raiseDelayS`, `clearDelayS`; `doorMaxOpenS`, `powerLossDelayS`, `faultDelayS`, `telemetryIntervalS`) with `version`, `updatedAt`, `updatedBy`; `state` is `none` (never configured: version 0 and the factory defaults), `pending`, `applied` or `rejected`. |
| `PUT /api/devices/:id/config` | `threshold:configure` | Same view, `pending`. The body is the full configuration, validated with the ranges of `docs/protocol.md` (`validateDeviceConfig` in `packages/schemas`): 422 for a value out of range, a low limit that is not below `high - 2 x hysteresis`, or more probes than the device has. Probes left out keep the defaults. The version becomes `max(desired, version the device reported) + 1` (409 "version space exhausted" beyond 4294967295), the change is audited (`device.config.update`) and a `device-config` job is queued. Optional `expectedVersion` (the desired version the form was loaded with): 409 when it is not the current one; a concurrent first save is 409 too. |

Another tenant's device is 404, a device outside an ADMIN's sites is 403 (both routes).

The worker consumes the `device-config` queue: a `send` job publishes `CONFIG` to the device's
`down` topic (QoS 1) and records `lastSentAt` and the send count; a repeatable `sweep` job every
30 s resends to online devices that do not run their desired version: no confirmation yet, or the
last `HELLO` reports another version (a reboot lost it), except a version the device rejected.
Backoff between sends of a device that never answers: 30 s, 60 s, 120 s ... up to 10 min, reset by
any `CONFIG_RESULT` and by a new `PUT`. `HELLO` with a `config_version` other than the desired one
queues a send; `CONFIG_RESULT` is stored (an `applied` for the desired version becomes
`appliedVersion`, with the values the device now runs). A `stale` for the desired version raises
it above the version the device runs, keeps the values, audits `device.config.rebase` (system) and
sends again. Config versions are `BIGINT` columns (the wire is u32), converted to numbers at the
store boundary. `/api/overview` and `/api/devices/:id/series` take probe 1 limits from the applied
configuration while the device still reports that version, else from the alarm thresholds.

## Temperature report (PDF)

Design and rules: `docs/architecture.md` (Temperature report). Code in `src/reports/`.

| Route | Permission | Response |
|---|---|---|
| `GET /api/reports/temperature.pdf?siteId=&from=&to=&locale=` | `report:read` | `application/pdf`, `Content-Disposition: attachment; filename="sentinela-<site-slug>-<from>-<to>.pdf"`, `Cache-Control: no-store`. `from`/`to` are `YYYY-MM-DD` in the site's time zone, both included, at most 31 days; `locale` is `pt-BR` (default) or `en`. Another tenant's or unknown site is 404, a site outside an ADMIN's assignments 403, a bad range or date 422, a period with over 600 000 readings 422 (`VALIDATION`, choose a shorter period), more than 10 reports a minute or a second one while one runs for the same user 429 (`RATE_LIMITED`). Audited as `report.temperature`. |

- `aggregate.ts` (daily figures, minutes outside, readings at 08:00 / 16:00, gaps), `time.ts` (local
  days and DST), `build.ts` (report data), `render.ts` (pdfkit, A4), `strings.ts` / `format.ts`
  (pt-BR and en), `reports.sql.ts` (the raw SQL, tenant condition tested), `reports.service.ts`.
- Fonts: IBM Plex Sans and Mono (SIL OFL) in `assets/fonts/` with their licence; the Dockerfile
  copies the folder into the image. pdfkit reads WOFF, so no conversion step exists.
- Reference test: `test/fixtures/temperature-report.pdf` (uncompressed, byte for byte) and its
  text `temperature-report.txt` / `.en.txt` (extracted with `unpdf`, a dev dependency) are
  compared in `test/reports-render.test.ts`. After an intentional change to the layout or the
  strings, regenerate them with `pnpm --filter @sentinela/api report:golden` and review the diff.
- Limits: `DeviceConfigHistory` (one row per applied config version, written by
  `PrismaIngestStore.recordConfigResult`; the migration backfills it from `DeviceConfig`) gives the
  limits in force at each time, so a mid-period change counts minutes against the right limit; see
  `docs/architecture.md`. Before the first applied version the alarm thresholds stand in.
- A count query runs before the readings are read (one query per device afterwards): over
  `MAX_REPORT_READINGS` (600 000) the request is a 422, so memory stays bounded whatever the
  telemetry interval.

## Alerts

Design and data flow: `docs/architecture.md` (Alerts). Code in `src/alerts/` (pipeline) and
`src/alarms/` (acknowledgement, stream).

| Route                      | Access                          | Notes                                                                     |
| -------------------------- | ------------------------------- | ------------------------------------------------------------------------- |
| `POST /api/alarms/:id/ack` | `alarm:ack` + site scope        | body `{ note? }`; idempotent (second call keeps the first); audited        |
| `GET /api/alarms/stream`   | `alarm:read`                    | Server-Sent Events, `event: alarm`, data `AlarmStreamEvent`; scoped        |
| `GET /api/ack/:token`      | public, throttled per client IP | shows the alarm (`AckLinkView`); never changes anything                    |
| `POST /api/ack/:token`     | public, throttled per client IP | acknowledges as the link's person, channel `EMAIL_LINK`; spends the token  |

`GET /api/alarms` and `GET /api/alarms/:id` now carry `ack` (`null` until acknowledged). Unknown,
expired and used tokens are one identical `404`.

- **Worker** also runs the alert pipeline: BullMQ queues `alarm-events`, `mail` (limiter
  `MAIL_RATE_PER_MINUTE`, priorities OPEN > CLOSE > REMINDER > DIGEST) and `alert-sweeps`
  (reminders every 5 minutes, digest hourly), and sends through SMTP (`MailerService`). Job ids are
  deterministic (`open-<alarm>`, `close-<alarm>`, the notification id), the `Notification` unique
  keys are the dedupe.
- **Budget**: Redis counter per UTC day. Below 90% of `MAIL_DAILY_CAP` everything is sent; from 90%
  reminders and digests are `SKIPPED` (`budget`); OPEN and CLOSE go until the cap, then everything
  is `SKIPPED` (`daily-cap`). Skips are counted and logged.
- **Ack links**: one `AckToken` per notification, SHA-256 stored, 72 h. Every OPEN or REMINDER
  e-mail has its own token (kept even if the send fails); acknowledging with one burns all tokens
  of that (alarm, recipient). The recipient must still belong to the alarm's site at send time and
  at link time (`not-recipient` / 404). The system client is used by
  the token lookup (`alarms/ack-links.service.ts`) and the worker sweeps
  (`alerts/sweep-directory.ts`); everything else is tenant-scoped (`AckToken` and `Notification`
  are in the safety net).
- **Employees** are deleted after their link to alarms is cleared (`ackedByEmployeeId`); the alarm
  keeps `ackedByName`.
- **Live updates**: Redis pub/sub `alarms:<tenantId>` carries only `{ type, alarmId }`; the SSE
  handler reloads the alarm through the scoped query and drops what the caller may not see. It
  re-validates the session and reloads the actor at most every 30 s per connection (signed out,
  inactive or suspended ends the stream with `event: end`) and caps a stream at 10 minutes.
- **Ingestion and Redis**: announcing a transition waits for Redis at most 1.5 s; after a timeout
  announcements are fire-and-forget for 30 s (at most 100 in flight, the rest dropped and counted);
  the 5-minute sweep re-plans alarms without notifications.

## AI (worker)

`src/ai/`: the AI worker of the alarm pipeline. Claude is called only from the BullMQ consumer of the
queue `ai` in the worker process (`AiRuntime`), per event, with structured output; the API only reads
results and enqueues questions. Design, budget and flow: `docs/architecture.md`.

- Jobs: `diagnose` (queued by the alarm-opened announcement for `ANOMALY`, `TEMP_HIGH`, `TEMP_LOW`,
  `POWER_LOSS`), `weekly-sweep` (hourly) and `weekly-site`, `answer-question`.
- API: the alarm detail carries `diagnosis`; `GET /api/sites/:id/weekly-reports`,
  `GET /api/weekly-reports/:id`, `POST /api/devices/:id/questions` (202, 10/hour/user),
  `GET /api/questions/:id`, `GET /api/platform/ai-usage?month=YYYY-MM` (PLATFORM).
- `AI_MODE`: `off` (default), `fixture` replays `test/fixtures/ai` (CI, `make e2e`), `live` calls the
  API and must be set explicitly (a key alone never enables it; `live` without a key fails at start).
  The worker announces the mode and `GET /api/platform/ai-mode` (PLATFORM) returns `{ mode }`; the e2e
  suite refuses to run unless it says `fixture`.
- Budget: the per-tenant check can be overshot by up to the worker concurrency (2) in calls; an
  unpriced model is estimated at the most expensive known price.
- Scripts (never run in CI, need `ANTHROPIC_API_KEY` in your shell, cost money):
  - `pnpm --filter @sentinela/api ai:record`: prints the token and cost estimate per case and in
    total, then exits; `ai:record --yes` re-records the fixtures (`"recorded": true`).
  - `pnpm --filter @sentinela/api ai:eval`: prints the token and cost estimate per case and exits;
    `ai:eval --yes` runs the eight cases live, checks them and writes `eval/results/<date>.md`.
    `--task <name>` keeps one task; `--models haiku,sonnet,opus` runs the same cases on several
    models and prints a comparison table (pass/fail, tokens, cost, latency).
- Tests are unit tests with a mocked SDK and fixtures; no test calls the API.

## Billing (sandbox only)

`src/billing/`: plans, the device pool, the subscription and the payment webhook. Design and rules:
`docs/architecture.md` (Billing). Money is integer BRL cents everywhere; the Asaas adapter converts to
reais (`value: 49.9`) at the edge only.

- **Provider**: `PaymentProvider` (`createCustomer`, `createSubscription`, `updateSubscriptionValue`,
  `cancelSubscription`, `getPaymentUrl`) with `AsaasProvider` (`fetch` to `ASAAS_BASE_URL`, header
  `access_token`, 10 s timeout, typed `ProviderError`, the key is never logged or put in a message)
  and `FakeProvider` (deterministic ids, calls recorded in Redis, used by CI and `make e2e`).
  `BILLING_PROVIDER=fake` is the default; `asaas` must be asked for explicitly (a key alone never
  selects it) and needs `ASAAS_API_KEY` and `ASAAS_WEBHOOK_TOKEN` (a placeholder containing `dev-only` or `insecure` is refused in every
  environment). The config refuses the fake in
  production and a non-sandbox `ASAAS_BASE_URL` unless `ASAAS_ALLOW_PRODUCTION=true`.
- **Pricing**: `GET /api/public/pricing`, `POST /api/public/quote` (public, 30/min per address),
  `PUT /api/platform/pricing` (PLATFORM, audited, tiers must cover every device count once).
  Marginal volume tiers in the `PriceTier` table, illustrative until validated.
- **Subscription** (OWNER, `billing:manage`; an ADMIN gets 403): `GET /api/billing`,
  `POST /api/billing/checkout` (only with no subscription or a CANCELED one), `PUT /api/billing/quantity`
  (increase now, decrease next cycle), `PUT /api/billing/allocations` (the request replaces the
  allocations; never calls the gateway), `POST /api/billing/cancel` (the tenant stays ACTIVE).
  `GET /api/billing/notice` returns `{ subscriptionStatus }` to every user of the tenant (no amounts).
  The view carries `chargedCents` (what the gateway bills) beside `monthlyCents` (the current price
  list for the quantity). Checkout, quantity and cancel never call the gateway inside a transaction:
  they write an intent under the tenant row lock, call the gateway, then settle in a second short
  locked transaction; a gateway failure changes nothing, and a database failure afterwards is
  reconciled by the 10-minute sweep (see `docs/architecture.md`, Billing). A second change while one
  is in flight is a 409. Checkout reserves the row first (a concurrent checkout is a 409 before any
  gateway call).
- **Platform billing**: `POST /api/platform/pricing/reprice` (PLATFORM, audited) applies the current
  price list to every live subscription at the gateway; editing the tiers alone does not, existing
  subscriptions keep `chargedCents` until their next quantity change. `GET /api/platform/billing/attention`
  lists subscriptions only a human can settle (an orphaned gateway subscription, a checkout that never
  finished) and `POST /api/platform/billing/attention/:tenantId/resolve` clears the flag.
- **Pool**: `POST /api/devices/claim` also needs a free slot in the site's allocation (409 with a
  message starting `POOL_FULL`); with no subscription (or a CANCELED one) the PLATFORM-set
  `pilotDevicePool` (`PUT /api/platform/tenants/:id/pilot-pool`) is the limit. The claim takes the same
  tenant row lock, so two claims for the last slot cannot both pass. Until the first invoice is paid
  (status PENDING) the pool is `min(quantity, max(pilotDevicePool, 3))`; OVERDUE keeps the full quantity.
  The billing migration raises `pilotDevicePool` to the devices a tenant without a subscription holds.
- **Webhook** `POST /api/webhooks/asaas` (public, no `Origin` needed): the `asaas-access-token` header
  is compared in constant time with `ASAAS_WEBHOOK_TOKEN` (wrong, missing or unset: the same 401). The
  event is stored in `BillingEvent` (unique provider event id) before anything else, queued on
  `billing-events` and answered `200 { received: true }`; a duplicate is a 200 and is not applied
  again. The worker (`BillingRuntime`) applies it (`BillingEventProcessor`): invoices are keyed by the
  provider payment id and only move forward, the subscription status follows the invoices, an unknown
  tenant or event is stored and marked processed; a payment id owned by another tenant is recorded as
  `payment_owned_by_other_tenant`. Events are applied under the tenant lock (worker concurrency 1).
  A sweep every 10 minutes reconciles gateway changes that never settled, flags checkouts that never
  finished, turns billing cycles (a scheduled decrease: intent, gateway, settle) and replays events
  whose job was lost.
- **Help and support**: `POST /api/billing/help` (OWNER, 10/hour, 202 `{ id }`) queues the AI task
  `help` (grounded on `src/ai/help-facts.ts` and the current tiers), `GET /api/billing/help/:id` polls
  it; `POST /api/billing/support` (OWNER or ADMIN) stores a `SupportRequest` and e-mails
  `LEADS_NOTIFY_EMAIL`.
- **Test hooks** (`/api/test/billing/*`, PLATFORM, 404 unless the fake provider is selected and
  `NODE_ENV` is not production): emit an Asaas-shaped event for a tenant, read an event's state and the
  calls the fake received. They go through the real intake, queue and worker.
- **Try the real sandbox**: create a sandbox account at asaas.com, put the key in `.env`
  (`BILLING_PROVIDER=asaas`, `ASAAS_API_KEY=...`, `ASAAS_WEBHOOK_TOKEN=<random, 16+ chars>`), register
  the webhook in the Asaas sandbox panel for `https://<public api host>/api/webhooks/asaas` with the
  same token (use a tunnel for a local stack), check out as an owner, then confirm the charge in the
  panel (or `POST /v3/sandbox/payment/{id}/confirm`) and watch the invoice and status change.
- Tests: unit tests with a mocked `fetch`, an in-memory stand-in for the database (`test/billing-fakes.ts`)
  and the fake provider; no test calls Asaas.

## Environment

| Variable             | Default                                   | Notes                                                  |
| -------------------- | ----------------------------------------- | ------------------------------------------------------ |
| `PORT`               | `4000`                                    |                                                        |
| `DATABASE_URL`       | none                                      | e.g. `postgresql://user:pass@localhost:5432/db`        |
| `REDIS_URL`          | none                                      | e.g. `redis://localhost:6379`                          |
| `MQTT_URL`           | none                                      | e.g. `mqtt://localhost:1883`                           |
| `BETTER_AUTH_SECRET` | none                                      | at least 32 characters; `openssl rand -base64 48`      |
| `WEB_URL`            | none                                      | public origin of the web app, e.g. `http://localhost:3000`; the cookie is `Secure` only when it is `https` |
| `MQTT_ADMIN_USERNAME` / `MQTT_ADMIN_PASSWORD`   | none            | API: broker admin account (manages device clients; also the seed) |
| `MQTT_HEALTH_USERNAME` / `MQTT_HEALTH_PASSWORD` | none            | API: account of the health check client (`sentinela/health/#`)    |
| `MQTT_INGEST_USERNAME` / `MQTT_INGEST_PASSWORD` | none            | worker: the `ingest` account                                       |
| `INGEST_QUEUE_LIMIT` | `1000`                                    | worker: messages held in memory; beyond it the newest are dropped |
| `DEVICE_SILENT_AFTER_S` | `600`                                  | worker: silence before a `DEVICE_SILENT` alarm         |
| `DEVICE_SILENT_CHECK_S` | `30`                                   | worker: how often the silent check runs                |
| `REMINDER_INTERVAL_MIN` | `30`                                   | worker: minutes between reminders of an unacknowledged alarm |
| `REMINDER_MAX`       | `3`                                       | worker: reminders per alarm and person                 |
| `MAIL_RATE_PER_MINUTE` | `20`                                    | worker: global send rate                               |
| `MAIL_DAILY_CAP`     | `450`                                     | worker: e-mails per UTC day (reminders/digests stop at 90%) |
| `AI_MODE`            | `off`                                     | worker: `live` (explicit, needs the key), `fixture` (CI, `make e2e`) or `off` |
| `ANTHROPIC_API_KEY`  | none                                      | worker only, never committed; never reaches the API process |
| `AI_MODEL_DIAGNOSIS` / `AI_MODEL_QUESTION` / `AI_MODEL_HELP` | `claude-haiku-5-5` | worker: model of each task (must be in `src/ai/prices.ts`) |
| `AI_MODEL_WEEKLY_REPORT` | `claude-sonnet-5-5`                   | worker: model of the weekly report                     |
| `AI_ESCALATION`      | `on`                                      | worker: `on` retries an unusable answer once on the next model up (haiku, sonnet, opus); `off` never does. `AI_MODEL` is ignored (warned) |
| `AI_WEEKLY_BATCH`    | `on`                                      | worker, live mode only: `on` sends the weekly reports as one Message Batch (50% of the price, up to 24 h, then per-site fallback); `off` makes one normal call per site |
| `AI_TENANT_MONTHLY_BUDGET_USD` | `5`                             | worker: per-tenant monthly AI budget (estimated cost)  |
| `BILLING_PROVIDER`   | `fake`                                    | `fake` or `asaas` (explicit; refused: fake in production) |
| `ASAAS_API_KEY`      | none                                      | sandbox key, only in `.env`, never logged or committed |
| `ASAAS_BASE_URL`     | `https://api-sandbox.asaas.com/v3`        | anything else needs `ASAAS_ALLOW_PRODUCTION=true`      |
| `ASAAS_WEBHOOK_TOKEN` | none                                     | 16+ characters; the `asaas-access-token` webhook header (unset: every webhook is a 401) |
| `ASAAS_ALLOW_PRODUCTION` | `false`                               | real charges: only with customers                      |
| `SMTP_USER` / `SMTP_PASSWORD` / `SMTP_SECURE` | none         | optional SMTP login (e.g. a Gmail app password in a pilot) |
| `SEED_DEVICE_PASSWORD` | `sentinela-dev-device`                  | seed only: MQTT password of the four simulator devices |
| `SMTP_HOST`          | none                                      | Mailpit in development and CI                          |
| `SMTP_PORT`          | none                                      | `1025` for Mailpit                                     |
| `MAIL_FROM`          | `Sentinela <no-reply@sentinela.local>`    |                                                        |
| `SEED_PASSWORD`      | `sentinela-dev-password`                  | seed only, development only                            |

The API needs the admin and health accounts; the worker needs `DATABASE_URL`, `REDIS_URL`,
`MQTT_URL`, the ingest account, `WEB_URL` and `SMTP_HOST`/`SMTP_PORT` (`loadWorkerConfig`: it sends
the alert e-mails), and none of the HTTP-only variables.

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
- Pilot device pools (no subscription is seeded): Fresh 20, Polar 5, so claims keep working.
- `platform@sentinela.example` (PLATFORM, no tenant).

- The four simulator devices (`sim-door-01`, `sim-normal-01`, `sim-power-01`, `sim-warming-01`):
  broker clients with `SEED_DEVICE_PASSWORD` (created, or re-keyed if they exist; needs
  `MQTT_URL` and the admin account), claim codes `CLAIM-<DEVICE ID IN UPPER CASE>`. door-01 is
  claimed into Fresh / Padaria Centro, normal-01 into Fresh / Padaria Fábrica, power-01 into Polar /
  Loja Praia; warming-01 stays unclaimed for the claim test.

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
