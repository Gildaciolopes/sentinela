# Architecture

> Draft. Updated as each component is built; it describes intent until the code exists.

## Overview

```mermaid
flowchart LR
    subgraph device["Device (ESP32-S3)"]
        S[probes, door, power, accelerometer, mic] --> C["core/ (C++17)\nstate machines + anomaly detector"]
    end
    C -- "MQTT over TLS\n(features and events, never raw audio)" --> M[(Mosquitto)]
    SIM["device simulator\n(core on the host)"] -- MQTT --> M
    M --> ING["api: ingest worker"]
    ING --> DB[(PostgreSQL)]
    ING --> Q[[BullMQ / Redis]]
    Q --> AL["alert worker"] --> MAIL[SMTP / Mailpit]
    Q --> AI["AI worker\n(Anthropic SDK)"] --> DB
    Q --> REP["report worker\n(PDF)"]
    API["api: REST"] --> DB
    WEB["web: Next.js dashboard"] --> API
```

## Principles

- **One portable core.** Protocol, alarm state machines and the anomaly detector are plain C++17
  with an injected clock and transport, no heap in the firmware build, warnings as errors. The same
  code runs on the ESP32-S3 and inside the host device simulator, so most behaviour is tested
  without hardware.
- **Alarms never depend on the network or the AI.** The device decides alarm states; the server
  also raises "device silent" alarms. Claude explains events afterwards.
- **Events, not streams, reach the AI.** The AI worker is triggered by anomaly events, weekly
  schedules and user questions, with bounded context (machine profile, aggregates, recent events).
  The API key lives only in the backend.
- **Self-hosted and open source.** Every runtime dependency must be self-hostable under an OSI
  license (Mosquitto rather than EMQX, whose newer versions are source-available only).
- **Privacy by design.** Raw audio stays on the device; only spectral features and scores leave it.
- **Multi-tenant from day one.** Every tenant-owned row carries `tenantId`; isolation is enforced in
  the API, backed by a data-layer safety net, and proven by tests.
- **Monolith first.** One NestJS application with modules (devices, telemetry, alarms, notifications,
  AI, reports, accounts) and separate worker processes from the same codebase.

## Components

| Path | Responsibility |
|---|---|
| `core/` | Message codec, alarm machines (temperature with hysteresis and minimum duration, door, power), anomaly detector, C API |
| `firmware/` | ESP32-S3 adapters: sensors, Wi-Fi/MQTT, BLE provisioning, OTA |
| `apps/api/` | REST API, MQTT ingest, alarm and notification pipeline, AI and report workers, billing (plans, subscriptions, payment webhooks) |
| `apps/web/` | Dashboard (sites, devices, live readings, alarms, reports, plan and invoices) and public website (landing page, loss calculator, waitlist) |
| `packages/schemas/` | Shared types and validation for API payloads and MQTT messages |
| `ml/` | Offline evaluation of the detector on public datasets and bench recordings |
| `infra/` | Docker Compose services and configuration |

## Multitenancy and permissions

Sentinela is multi-tenant from the first migration. A **tenant** is the customer company (for
example a bakery chain); a **site** is one of its units (each bakery). Devices and machines belong
to a site, so every reading, alarm and report has a tenant.

```
Tenant (company; status ACTIVE | SUSPENDED | CANCELED)
 ├── Subscription (status NONE | PENDING | ACTIVE | OVERDUE | CANCELED)
 └── Site (unit) ──< Device ──< Machine / probes
User (dashboard login; one tenant, one role) ──< SiteAssignment >── Site
Employee (contact, no login) ──< EmployeeSite >── Site
```

| Role | Login | Scope | Can |
|---|---|---|---|
| `OWNER` | yes | whole tenant | everything in the tenant: sites, users and roles, employees, subscription and device allocation, settings |
| `ADMIN` | yes | assigned sites | devices, thresholds, alarm rules, employees of those sites, reports |
| `PLATFORM` | yes | all tenants (no tenant) | internal operations only (support, tenant status), audited |

One owner login manages the whole company; admins see only the sites they are assigned to.

**Employees are contacts, not users.** Staff at a bakery should not need a dashboard: an employee
is a record (name, e-mail, later a WhatsApp number) linked to one or more sites. Employees receive
the alerts of their sites and acknowledge an alarm with a signed link in the e-mail: one click, no
password, valid only for that alarm, expiring, and recorded in the alarm history with who
acknowledged it. Later, with paying customers, the same contacts talk to a WhatsApp bot (acknowledge
an alarm, ask for the current status, get the AI explanation). Roles map to **permissions** (for example `alarm:ack`, `device:configure`,
`user:invite`, `billing:manage`) in one shared matrix in `packages/schemas`, used by both the API
guards and the dashboard, so adding a role later (a read-only viewer for a site supervisor, an
external refrigeration technician) means adding a row, not rewriting checks.

Enforcement, in layers (all implemented in `apps/api`):

1. **Authentication** is Better Auth running inside the API at `/api/auth/*` (e-mail and password,
   public sign-up disabled, sessions in PostgreSQL). The web app proxies `/api/*` to the API, so
   the session cookie is first-party. A global `SessionGuard` validates the cookie on every
   request, loads the user fresh from the database (role, tenant, tenant status, assigned sites)
   and sets the request's actor from that row, never from anything the client sent. A deactivated
   user is refused at sign-in and at every request, and deactivating a user deletes their sessions.
2. **Permissions**: `@RequirePermission(...)` is checked against the shared matrix by a guard. A
   route with no annotation is denied (fail closed); only public routes (health, invitation
   lookup and accept) and `/api/me` opt out explicitly. A tenant that is `SUSPENDED` or
   `CANCELED` gets `403 TENANT_INACTIVE` on every route except `/api/me`.
3. **Policy service**: `scope*()` helpers return the `where` filter for the current user (the tenant
   for `OWNER`, the tenant plus assigned site IDs for `ADMIN`, a match-nothing filter for
   `PLATFORM` or a user without a tenant); `assert*()` helpers resolve a concrete site and decide
   the status code.
4. **Tenant safety net** in the data layer: the application Prisma client is wrapped by a client
   extension that throws `TenantScopeError` for any read, update, delete, count, aggregate or upsert
   on a tenant-owned model without a `tenantId` condition (top level or inside `AND`; `OR` and
   `NOT` do not count), for a `findUnique` without `tenantId`, for a create without `tenantId`,
   and for any attempt to change a row's `tenantId`. A violation is a logged `500`, never data.
   The decision is a pure function with its own unit tests. Raw SQL and nested writes are outside
   its reach and are covered by review and the isolation tests; the only raw SQL is the dashboard's
   bucketed series and the latest-limits lookup (`apps/api/src/devices/series.sql.ts`), which always carry an explicit
   `"tenantId"` condition checked by a unit test. A second, unwrapped **system
   client** exists for the few places that cannot know the tenant yet: the Better Auth adapter,
   the session guard (it reads the user to learn the tenant), PLATFORM routes, token-based
   invitation lookup and acceptance, the cross-tenant e-mail uniqueness check, the device
   inventory (not tenant data), the public-site leads store (not tenant data) and the ingestion
worker's device lookup, and the seed. A
   test fails the build if any other file imports it.
5. **Database constraints** back the application up: every link between tenant-owned rows is a
   composite foreign key that includes the tenant (an assignment can never point at another
   tenant's site), and a check constraint requires `tenantId IS NULL` exactly for `PLATFORM` users.
6. **Responses**: a resource of another tenant, or an id that does not exist, answers `404` (its
   existence is not revealed); a site of the same tenant outside an admin's assignments answers
   `403`. Errors share one body, `{ statusCode, code, message }`, with the codes in
   `packages/schemas`.
7. **Audit**: every mutation, and every PLATFORM action, writes an `AuditLog` row in the same
   transaction as the change.
8. **Tests**: unit tests for the matrix, policy, guards and safety net, plus API and Playwright
   isolation tests that prove tenant A cannot list, open or modify tenant B's data and that an
   admin cannot reach an unassigned site. An acknowledgement link works only for its own alarm and
   expires (alerts, later). They run in CI.

**Invitations** create every account except platform operators and the seed. An owner (or PLATFORM,
for a new tenant's first owner) invites an e-mail address; the API stores only the SHA-256 of a
32-byte random token, sends a link valid for 7 days by SMTP, and the invitee sets a name and a
password (12 characters or more). The token works once; accepting creates the user, its Better Auth
credential and the site assignments in one transaction. The token is validated before the password
is hashed. An address that already has an account, or a pending invitation from the same tenant, is
rejected with a generic `409` ("This address cannot be invited") that never says which. A pending
invitation from another tenant does not block: the first to accept wins and the other one is revoked
at accept with `409`. Trade-off: one account per e-mail address is a product rule, so the boolean
"this address is taken" leaks to any inviting owner; it is accepted and rate-limited (30 invites per
user and 10 public lookups or accepts per client address per minute).
A failed e-mail keeps the invitation pending (`502`, "use resend"): an owner re-sends with
`POST /api/invitations/:id/resend`, PLATFORM with `POST /api/platform/tenants/:id/owner-invitation`.

**Public site leads.** `POST /api/public/waitlist` and `POST /api/public/contact` take the forms
of the public website (schemas in `packages/schemas/src/leads.ts`). They are public but keep the
origin check, are limited per client address (5 per minute in memory, keyed by the IPv4 address or
the IPv6 /64; 30 per rolling 24 h counted from the stored `Lead` rows by pseudonymised address;
`429 RATE_LIMITED`), and require consent with the current text version. The in-memory limiter
evicts its oldest buckets when full and is never cleared as a whole. A filled honeypot field
(`fax_only`, a name autofill does not target) answers `200 { ok: true }` and stores and sends
nothing; it is logged with the browser family and counted. A new lead, a repeated waitlist
e-mail and a bot all get the same `{ ok: true }`, and e-mail is sent after the response, so neither
content nor timing reveals whether an address is known. A `Lead` is platform data (no `tenantId`,
outside the tenant safety net, reached only through the system client in `leads.store.ts`). It
stores the form fields, locale, consent version, a pseudonymised client address
(HMAC-SHA256 under the secret `LEADS_IP_SALT` over the IPv4 address or IPv6 /64; the raw address is
never stored) and the browser family only.

*Waitlist double opt-in.* A new waitlist lead is stored as pending with a confirmation token (32
random bytes, only its SHA-256 stored, 7-day expiry). One confirmation e-mail per address per 24 h
(`lastConfirmationSentAt`, claimed atomically) carries `${WEB_URL}/lista-de-espera/confirmar?token=`
(`/en/waitlist/confirm`); its wording is fixed and echoes nothing the visitor typed. That page only
shows a button: `POST /api/public/waitlist/confirm` confirms, a GET never does. Only confirmed
leads count as consented for any later e-mail. A repeat submission never overwrites the row; for a
pending address it may re-send the link within the 24 h limit. A contact message notifies
`LEADS_NOTIFY_EMAIL` only: the visitor gets no automatic e-mail.

*Retention and erasure.* A daily BullMQ job in the worker deletes leads older than 24 months,
unconfirmed waitlist entries older than 30 days and contact leads older than 24 months
(`lead.retention` audit row, count only). `DELETE /api/platform/leads?email=` (PLATFORM,
`tenant:manage`, audited as `lead.delete`, count only) deletes every lead of an address: it is how
privacy requests received through the contact form are handled.
`GET /api/platform/leads?kind=&limit=` and `GET /api/platform/leads.csv` (PLATFORM, `tenant:read`)
list them, audited as `lead.list` and `lead.export`; the CSV neutralises spreadsheet formulas.

**API error body.** `{ statusCode, code, message }`; a 422 (`VALIDATION`) adds
`issues: [{ path, message }]` (dotted field path and zod's generic message, never the submitted
value). The web forms read `issues` to mark fields.

**Network trust.** Only the web app is public. The API port is never published outside the host
(Compose binds it to `127.0.0.1` for development only) and the API trusts `x-forwarded-for`,
`x-forwarded-host` and `Origin` from the web proxy alone. The proxy drops every client-supplied
address header (`x-forwarded-for`, `x-real-ip`, `forwarded`, `x-client-ip`, `cf-connecting-ip`,
`true-client-ip`) and sends one `x-forwarded-for` with the last hop it saw, so rate limits are per
client and cannot be dodged by spoofing. Production therefore runs the web app behind a reverse
proxy that sets `x-forwarded-for` itself. State-changing requests need an `Origin` equal to
`WEB_URL` on both the web proxy and the API (login CSRF), request bodies are capped at 1 MiB, and
production refuses to start with a development secret or an `http` `WEB_URL`.

Devices authenticate to Mosquitto with per-device credentials and ACLs limited to their own topics;
the server maps device → site → tenant, so a device can never publish into another tenant's data.
The details are in the next section.

## Device ingestion

```mermaid
flowchart LR
    D["device\n(user = device id)"] -- "up / status (QoS 1)" --> M[(Mosquitto\ndynamic security)]
    M --> W["ingest worker\n(account: ingest)"]
    W -- "ACK on down" --> M
    W -- "tenant-scoped writes" --> DB[(PostgreSQL)]
    J[["BullMQ repeatable job"]] --> W
    API["api (account: admin,\nhealth)"] -- "createClient ..." --> M
    API --> DB
```

**Device credentials.** Each device is a Mosquitto client created through the dynamic security
plugin (`$CONTROL/dynamic-security/v1`): username = device id, a random 24-byte password, role
`device`. The role's ACL uses `%u`, so a device may publish only `sentinela/v1/d/<its id>/up` and
`.../status` and subscribe only to its own `.../down`. Anonymous clients are refused. The API holds
the broker admin account (used only to manage clients, one short-lived connection per command) and a
separate health account; the worker holds the `ingest` account that may read every `up` and `status`
topic and publish every `down` topic. No client sees another device's traffic except the worker.

**Provisioning and claim.** A PLATFORM user provisions a device (`POST /api/platform/devices`): the
broker client is created first, then the `ProvisionedDevice` inventory row (which is not tenant data
and holds the SHA-256 of the claim code; if the row cannot be written the broker client is removed
again). The device id, MQTT password and claim code are returned once and never stored in clear. An
OWNER, or an ADMIN of the site, claims the device (`POST /api/devices/claim`) with its id and claim
code into a site of their scope. The inventory lookup is the one deliberate unscoped read; the code
is compared in constant time, and an unknown id, a wrong code and a device claimed by another
tenant all answer the same `404`, so the endpoint reveals nothing about the inventory (only a
device already claimed by the caller's own tenant says `409`). The claim flips `claimedAt` with a
conditional update inside the transaction that creates the tenant's `Device`, so two simultaneous
claims cannot both win. Claim attempts are limited to 20 per user per minute.

**Worker.** `node dist/worker.js` (same image as the API, no HTTP) subscribes with QoS 1 and a
persistent session (its client id is its username: the broker sets `use_username_as_clientid`, so no
other client can take the id over), so frames published while it restarts are delivered afterwards.
It is a single instance for now; scaling out later means shared subscriptions with one username per
instance. Messages wait in a bounded in-memory queue (`INGEST_QUEUE_LIMIT`, default 1000); when it is
full the newest are dropped and counted (`dropped_overflow`): a device resends an alarm event that
was never acknowledged, and telemetry is best effort. The broker also caps a message at 1024 bytes.
Frames are decoded with the shared TypeScript codec and handled one at a time:

- Every CRC-valid 24-byte `ALARM_EVENT` or `ANOMALY_EVENT` is acknowledged, including events of unknown or unclaimed
  devices, duplicates, and events with a code this version does not know (stored raw for
  inspection) (protocol rule 7), so a device outbox always drains. For a claimed device the ACK is
  sent after the event is stored: if the database is down nothing is acknowledged and the device
  resends, so an outage never loses an alarm event.
- The device is found by the id in the topic with the system client (the id is not tenant-scoped
  until it is mapped to a `Device`); every write after that goes through the tenant-scoped client
  with the device's own `tenantId`, in one transaction per message.
- `HELLO` stores the firmware version and boot id; `TELEMETRY` stores a `Reading` (unique per
  device, boot and counter, so duplicates are ignored); the `status` topic sets the online flag.
  Any valid message updates `lastSeenAt` and closes an open `DEVICE_SILENT` alarm.
- `ANOMALY_EVENT` follows the same path as `ALARM_EVENT` (same ACK rule, dedupe and ordering): it is
  stored as an `AlarmEvent` with code `ANOMALY`, channel 0 (sound) or 1 (vibration), `value` = the
  score and `threshold` = the limit in force, and opens or closes an `ANOMALY` alarm per
  `(device, channel)`. One that does not decode (unknown channel or kind) is acknowledged and kept
  raw, like an unreadable alarm event.
- Alarm events are stored once per `(device, boot, event id)`. A raise opens an `Alarm` unless one
  is already open for `(device, code, channel)` (a partial unique index guarantees one open alarm);
  a clear closes it. Events apply in event id order within a boot: a clear older than the raise
  that opened the alarm is ignored, and a raise that arrives after its own clear is recorded as an
  alarm that is already closed. The alarm's peak is the reading with the largest magnitude seen at
  raise or clear.
- Counters (frames, stored, duplicates, unknown device, bad frame, acks, errors) are logged
  every minute. Shutdown on SIGTERM finishes the message in flight, then disconnects.

**Silent device alarm.** A BullMQ repeatable job (one scheduler in Redis, every
`DEVICE_SILENT_CHECK_S` seconds, default 30) opens a `DEVICE_SILENT` alarm for every claimed device
whose last sign of life (or claim time, if it was never heard) is older than `DEVICE_SILENT_AFTER_S`
(default 600). The check is repeated under a row lock when the alarm is opened, so a message that
arrives meanwhile wins. The alarm needs no cooperation from the device; the next message from it
closes it. Server-generated events use boot id 0 and a per-device sequence.

**Reading the data.** Devices, readings and alarms are tenant-owned rows (composite foreign keys to
the site, like every other link). They are read through the policy service by their site: another
tenant's device or alarm is `404`, one in a site outside an ADMIN's assignments is `403`.

## Remote threshold configuration

An owner (or an ADMIN of the device's site) changes a device's alarm limits from the dashboard; the
device applies them and confirms. The alarm decision stays on the device: it keeps running with the
configuration it has until a valid new one arrives, so a lost message or a down server never
disarms anything. Wire format: `CONFIG` / `CONFIG_RESULT` in [protocol.md](protocol.md).

```
PUT /api/devices/:id/config (threshold:configure, device in scope)
  -> validate (same ranges as the device) -> DeviceConfig.version = max(desired, reported) + 1, audit
  -> BullMQ job `device-config`
worker: job -> CONFIG frame on sentinela/v1/d/<id>/down (QoS 1), lastSentAt
device: validates, applies atomically (machines reset, a raised alarm is cleared first), answers
        CONFIG_RESULT(version, applied | rejected | stale) on .../up
worker: stores the answer; applied for the desired version -> appliedVersion + appliedValues
```

- `DeviceConfig` is tenant-owned, one row per device: the desired `values` (the `DeviceConfig` of
  `packages/schemas`) and `version`, who changed it, the applied version and values, the last
  result and the last send. `Device.configVersion` keeps the version the device reported in its
  last `HELLO` (or confirmed), so a new version is always above what the device runs.
- Versions are `u32` on the wire, so `Device.configVersion` and the `DeviceConfig` version columns
  are `BIGINT`; the server never goes above 4294967295 (a `PUT` beyond it is `409`, "version space
  exhausted").
- State shown in the dashboard: `none` (never configured, factory defaults), `pending` (desired
  version not confirmed, or the device reports another version than the applied one in its `HELLO`,
  e.g. after a reboot that lost it), `applied` (confirmed and still reported), `rejected` (the
  device refused the desired version).
- Delivery: a `send` job right after the change; a repeatable sweep every 30 s resends to every
  online device that does not run its desired version: not confirmed, or `Device.configVersion`
  (from `HELLO`) differs from the desired one, unless the device rejected that very version. A
  `HELLO` with another `config_version` also queues a send (skipped while the device is offline,
  the sweep then recovers it). Backoff for a device that never answers: 30 s, 60 s, 120 s ...
  capped at 10 min between sends, reset by any `CONFIG_RESULT` or a new `PUT`.
- `stale` for the desired version means the device already runs a newer version than the server
  knew: the server raises the desired version to `max(desired, version the device reported) + 1`
  with the same values, audits it as a system action (`device.config.rebase`) and sends it at once,
  so the dashboard never stays pending for that reason.
- Overview, charts and near-limit risk use probe 1 limits from the applied configuration, but only
  while the device still reports that applied version; desired values that are pending or rejected
  are never used. Otherwise (never configured, or the configuration was lost) they fall back to the
  thresholds of its latest TEMP_HIGH / TEMP_LOW alarm.
- `PUT` takes an optional `expectedVersion` (the desired version the form was loaded with); when it
  differs from the current one the save is `409` (someone else saved meanwhile), as is the second of
  two concurrent first saves.
- Every change is audited (`device.config.update`); every route is tenant-scoped (other tenant
  404, site outside an ADMIN's scope 403).

## Temperature report

The cold-chain log an inspector accepts: one PDF per site and period (at most 31 days), generated on
request by the API, never stored.

```
GET /api/reports/temperature.pdf?siteId=&from=YYYY-MM-DD&to=YYYY-MM-DD&locale=pt-BR|en
  (report:read, site in scope) -> 404 other tenant / unknown site, 403 site outside an ADMIN's
  scope, 422 range reversed, over 31 days, invalid date or over 600 000 readings,
  429 more than 10 a minute or a second one while one runs for the same user
  -> readings of the site's devices (raw queries, one per device, after a count) + alarms + limits history
  -> pure aggregation (src/reports/aggregate.ts) -> pdfkit renderer (src/reports/render.ts)
  -> application/pdf, Content-Disposition: attachment, Cache-Control: no-store; audit report.temperature
```

- **Period.** `from` and `to` are calendar dates in the site's time zone, both included. Days are
  local days (23 or 25 h on a DST change); every time in the PDF is the site's local time.
- **Per device and probe**: the limits in force and where they come from, then one row per day:
  minimum, maximum and average, the reading nearest to 08:00 and to 16:00 local time (at most 30
  min away, else "-"), and the minutes outside the limits.
- **Limits history.** Every `CONFIG_RESULT applied` for the desired version is also written to
  `DeviceConfigHistory` (tenant-owned, one row per device and version, same transaction as
  `DeviceConfig.appliedVersion`). The limits in force at a time are those of the last version
  applied by then; before the first applied version they are the latest TEMP_HIGH / TEMP_LOW alarm
  thresholds of the probe opened up to the end of that interval, else "not configured". Minutes
  outside and the bold figures use the limits in force at each reading's time. A probe whose limits
  were the same all period shows one line; when they changed, the header lists each stretch ("until
  20/03 14:05: max 5.0 C; then: max 12.0 C") and a footnote says the figures follow the limits in
  force at each reading. A new version with the same limits is not a change.
- **Minutes outside** integrate the held value: a reading holds until the next one, but at most 15
  min (a reading of 12 C before a 3 h silence counts 15 min; the rest is an unknown stretch listed
  as a gap), intervals are split at local midnight and at every change of limits, and the result is
  rounded up per day so a short excursion never shows as a clean day. A footnote says the minutes
  do not include periods without communication. Without limits the column is "-" (not computed).
  Readings are timed by the server's receive time.
- **Silence gaps**: stretches of 15 min or more without telemetry from a device inside the period
  (from its claim on; a device with no reading at all is silent for the whole period). Readings are
  fetched from 15 min before the start to 15 min after the end, so a silence that straddles a
  boundary is measured whole and reported clipped to the period.
- **Caps.** A count query with the same filters runs first: over 600 000 readings (all devices of
  the site) is a 422 `VALIDATION` asking for a shorter period, before any row is loaded. Per user
  one report at a time and at most 10 a minute (429 `RATE_LIMITED`; in-memory, per API process).
- **Alarms** overlapping the period for every device of the site, with who acknowledged and when
  (name stored at the time, channel dashboard or e-mail link); then a summary (days within the
  limits, minutes outside, alarms, gaps), a signature block (responsible person, signature, date)
  and a footer with the site, the period and "page x of y".
- **Same tenant rule as every read.** The readings query is raw SQL (`src/reports/reports.sql.ts`,
  like `devices/series.sql.ts`): it carries an explicit `"tenantId"` condition, the site and the
  device ids, and a unit test checks the generated text. Sites and devices go through the policy service.
- **Deterministic output.** The renderer is a pure function of the report data: the generation time
  is injected (the PDF info dates and the file id derive from it), nothing random, no clock, no
  network. Fonts are IBM Plex Sans and Mono (SIL OFL, licence next to them) read from
  `apps/api/assets/fonts`, which the API image ships. Number and date formats are written by hand
  per locale (not `Intl`), so the bytes do not depend on the ICU build. A reference PDF and its
  extracted text are committed under `apps/api/test/fixtures/` and compared in the tests;
  `pnpm --filter @sentinela/api report:golden` regenerates them after an intentional change.
- **Not an alarm path.** Reports do not use Claude or the network; alarms never depend on them.

## Alerts

```mermaid
flowchart LR
    I["ingest worker\n(alarm opens / closes)"] -- "after commit" --> E[["alarm-events\n(job id open-/close-<alarm>)"]]
    I -- "pub/sub alarms:<tenant>" --> R[(Redis)]
    E --> P["planner\n(recipients, notification rows)"]
    S[["sweeps: reminders 5 min,\ndigest hourly"]] --> P
    P -- "job id = notification id" --> M[["mail\n(rate limited, prioritised)"]]
    M --> B{"daily budget\n(Redis, UTC day)"}
    B --> SMTP["SMTP (Mailpit / Gmail)"]
    R --> API["api: GET /api/alarms/stream (SSE)"]
```

**Pipeline.** When the ingestion store commits an alarm opening or closing (including
`DEVICE_SILENT`), it queues an `alarm-events` job whose id is deterministic (`open-<alarmId>`,
`close-<alarmId>`) and publishes the change on Redis. Nothing here can fail an alarm: the alarm is
already stored, and a queue or Redis error is logged. The consumer resolves the recipients and
inserts one `Notification` row per recipient and kind; the rows are unique per `(alarm, recipient,
kind, sequence)`, so a re-delivered event, a restarted worker or a duplicate sweep creates nothing
new, and each row becomes one `mail` job whose id is the notification id. A row left `QUEUED` by a
crash between the two steps is queued again by the next delivery or by the sweep. Alarms never
wait for e-mail, the AI or the network (AGENTS.md rule 6).

**Recipients** (resolved when the notifications are created, not when the alarm opened): the
tenant's active owners, its active admins assigned to the alarm's site, and the employees linked to
the site. Every query carries the alarm's `tenantId`, so nobody from another site or tenant is
told. One address gets one e-mail per transition: recipients are de-duplicated by lower-cased
e-mail and a user wins over an employee (one e-mail, one acknowledgement link). A suspended tenant
still gets its alarm e-mails; only the dashboard is gated.

**Schedule.** `OPEN` at opening, `CLOSE` at closing (to the recipients of that moment, saying who
acknowledged or that nobody did), and `REMINDER k` for an open, unacknowledged alarm once
`now - openedAt >= k x REMINDER_INTERVAL_MIN`, for `k` up to `REMINDER_MAX` (defaults 30 minutes
and 3). A repeatable sweep every 5 minutes plans them; after a long pause it plans only the
latest due reminder, not a burst. An acknowledgement stops them (a reminder already queued is
skipped at send time). The same sweep recovers transitions whose `alarm-events` job was lost (alarms
without an `OPEN`/`CLOSE` notification in the last 30 minutes) and queues notifications left
`QUEUED` for more than 2 minutes again.

**Daily digest.** A repeatable job runs hourly. A recipient is an active owner or an admin (users
only). Their digest follows the site with the smallest id among the sites they cover: it is created
once the local time in that site's time zone is between 07:00 and 10:59 (a four-hour grace so a
restarted worker still sends it) and summarises that zone's previous local day for all their
sites together (opened, closed, still open, who acknowledged). One row per `(recipient, date)`
(unique); a day without alarms sends nothing. The message is built when it is sent.

**Mail budget.** The `mail` queue has a global limiter (`MAIL_RATE_PER_MINUTE`, default 20) and job
priority `OPEN` (1) > `CLOSE` (2) > `REMINDER` (3) > `DIGEST` (4). A Redis counter per UTC day
(`mail:sent:<day>`, reserved atomically before sending and given back if the send fails) enforces
`MAIL_DAILY_CAP` (default 450, under Gmail's 500): while fewer than 90% of the cap went out
everything is sent; from 90% `REMINDER` and `DIGEST` are marked `SKIPPED` (`budget`); `OPEN` and
`CLOSE` go on until the cap itself, after which everything is `SKIPPED` (`daily-cap`). Skips are
counted (`mail:skipped:<day>:<kind>`) and logged. SMTP errors are retried 3 times with exponential
backoff; after the last attempt any error (load, budget or SMTP) marks the row `FAILED` with a reason. The 5-minute sweep re-queues rows still `QUEUED` after 2 minutes, newest first, and gives up on rows older than 6 hours (`SKIPPED`, `stale`). Before sending, the recipient is checked again: an e-mail to someone who no longer belongs to the alarm's site (deactivated owner or admin, admin unassigned, employee unlinked) is `SKIPPED` (`not-recipient`). E-mail is plain text plus minimal HTML (no external
images or styles), pt-BR with an English line, with the site, device, alarm, value and limit with
units, the time in the site's time zone, the dashboard link and, for `OPEN` and `REMINDER`, the
personal acknowledgement link.

**Acknowledgement links.** One `AckToken` per notification: 32 random bytes, only their SHA-256
stored, valid for 72 hours, bound to that alarm and that person. Every `OPEN` or `REMINDER` e-mail
has its own token, created in the mail job just before sending and kept even if the send fails
(it was never delivered), so a link already in the mailbox is never invalidated by a later e-mail.
Acknowledging with any of them burns all tokens of that `(alarm, recipient)` in the same
transaction, so the other links answer 404 afterwards. Opening or using a link re-checks that the
person still belongs to the alarm's site (else 404). `GET /api/ack/<token>` only shows the alarm (mail
scanners and link previews issue GETs); `POST` acknowledges as that person with channel
`EMAIL_LINK` and spends the token with a conditional update. An unknown, expired or used token is
always the same 404; both routes are throttled per client address. The web app forwards the
visitor's address (derived like the proxy does) when it renders the public pages server-side, so
one visitor's attempts do not use up everyone's bucket; a throttled page says "too many attempts",
not "invalid link". The token row is found with the
system client (the caller has no tenant yet) and everything after is tenant-scoped. Acknowledging
a closed alarm is allowed (late acknowledgement); a second acknowledgement keeps the first. In the
dashboard `POST /api/alarms/:id/ack` (`alarm:ack`, optional note) follows the usual scope rules
(other tenant 404, out-of-scope site 403) and is audited; link acknowledgements by users are audited
too, and so are employees' (no actor user and no role; the employee id is in the entry's data).

**Live updates.** The worker and the API publish `{ type, alarmId }` on Redis channel
`alarms:<tenantId>` (opened, closed, acknowledged). `GET /api/alarms/stream` (`alarm:read`) is a
Server-Sent Events endpoint: for each signal it loads the alarm through the scoped query and sends
`event: alarm` only if the caller's scope includes its site (an ADMIN sees only assigned sites). The connection outlives the request's checks, so
the session (Better Auth, with the original cookie) and the actor (active, tenant status, role, site
assignments) are reloaded at most every 30 seconds per connection, before an event is sent and on
the heartbeat: a signed-out session, an inactive user or a tenant that is not `ACTIVE` ends the
stream with `event: end`, and a changed assignment applies at the next check. Each stream also ends
after 10 minutes with `event: end`; the client reconnects, which authenticates again, and refreshes
its data after every reconnect. It sends a heartbeat comment every 15 seconds, answers `Cache-Control: no-cache, no-transform` and
`X-Accel-Buffering: no`, and releases its subscription when the client disconnects. A reverse
proxy in front must not buffer it.

## AI diagnosis, weekly reports and questions

Claude runs only in the worker process, only per event: an alarm that opened, the weekly schedule,
a question a person asked. Never per reading, never from the request path, never from a device or a
browser; `ANTHROPIC_API_KEY` exists only in the worker's environment. Alarms and e-mails never wait
for it (AGENTS.md rule 6).

**Flow.** The alarm announcement (`AlarmChangeSink`, after the transaction commits and after the
notification job and the live update are queued) adds a `diagnose` job to the BullMQ queue `ai`
(`jobId diagnose-<alarmId>`, so a repeat is a no-op) for `ANOMALY`, `TEMP_HIGH`, `TEMP_LOW` and
`POWER_LOSS` alarms; a failing Redis or a disabled AI changes nothing else. The consumer
(concurrency 2, lowest priority: questions 5, diagnoses 10, weekly 20) builds the context, calls the
model through the `AiClient` port and stores the result:

- `AiDiagnosis`, one per alarm (composite foreign key, unique on the alarm). A refusal, an
  unparseable answer, a truncated answer, a provider failure or an exhausted budget is stored too,
  with `status` (`failed`, `refused`, `budget_exceeded`) and a reason, so nothing is retried in a
  storm. `GET /api/alarms/:id` returns `diagnosis`: `null` until it exists; for status `ok` the
  whole output (cause category and text, urgency, action, confidence, evidence, model); otherwise
  only `{ id, alarmId, status, createdAt }`.
- The closing e-mail includes the diagnosis (cause, urgency, action, confidence and the "automated
  advice" disclaimer) when one with status `ok` is stored at send time; the e-mail never waits for it.
- `WeeklyReport` per site and week (unique on site and Monday). An hourly sweep (`weekly-sweep`, at
  minute 5) queues a `weekly-site` job for every site whose local time is Monday 08:00 to 11:59 and
  that has no report for the previous Monday-to-Sunday week; the unique key and the job id dedupe.
  The report is e-mailed (notification kind `WEEKLY`, DIGEST priority and soft cap) to the owners and
  the admins assigned to the site; employees get no weekly report. In live mode the sweep does not
  queue a job per site: see "Weekly reports through Message Batches" below.
- `AiQuestion`: `POST /api/devices/:id/questions` (`device:read` plus device scope, 10 per hour per
  user and 60 per hour per tenant) stores it `pending` and answers 202 `{ id }`; the API only
  enqueues. `GET /api/questions/:id` is for the asker or the tenant's OWNER; the other tenant is 404.
- `WeeklyReport` rows carry a `status` (`ok`, `failed`, `refused`, `budget_exceeded`) and a reason;
  a week whose generation failed keeps a row without content, the report list and detail return it
  with its status and the web shows "report unavailable this week". It is never e-mailed. A weekly
  job that finds its report already stored plans the e-mails again (idempotent), so a failure
  between saving and queueing loses nothing.
- `AiUsage` per call (tenant, task, model, input, output, cache read and write tokens, estimated
  cost, `escalated`, `batch`, and a unique `jobKey`, the queue job id, so a retry after a recorded call
  records nothing twice: the key is `<jobKey>#<attempt>` with the BullMQ attempt number, so a retried job that
  repeats a billed call records it, while an exact replay of one attempt records nothing twice; the
  escalated call of an attempt uses `<jobKey>#<attempt>:escalated`).
  `GET /api/platform/ai-usage?month=YYYY-MM` (PLATFORM) aggregates it per tenant and task
  (`rows`, with `escalatedCalls` and `batchCalls`), per model (`byModel`) and the month's
  `escalations` and `batchCalls`.
  `AiDiagnosis` and `WeeklyReport` rows carry the `model` that produced the final answer and
  `escalated`.

**Model routing and escalation.** Each task runs on the smallest model that fits, set per task:

| Task | Variable | Default | Effort |
|---|---|---|---|
| diagnosis | `AI_MODEL_DIAGNOSIS` | `claude-haiku-5-5` | medium |
| question | `AI_MODEL_QUESTION` | `claude-haiku-5-5` | low |
| help | `AI_MODEL_HELP` | `claude-haiku-5-5` | low |
| weekly report | `AI_MODEL_WEEKLY_REPORT` | `claude-sonnet-5-5` | medium |

`AI_MODEL` (one model for everything) no longer exists; if it is still set the worker logs one
warning and ignores it. Every configured model must be in the price table or the worker refuses to
start, so an unpriced model never passes the budget. Escalation (`AI_ESCALATION`, default `on`,
`off` disables it) happens at most once per call, one step up: haiku-5-5 to sonnet-5-5, sonnet-5-5 to
opus-5-5; opus has no next step. It is triggered by an output that fails schema parsing, by
`stop_reason: max_tokens`, or by a 5xx (overloaded included) that persists after the client's own
retry. It is never triggered by a `refusal` (stored as `refused`: Haiku 5.5 has no server-side
fallback, and only `claude-opus-5-*` sends the fallback beta) nor by `budget_exceeded`. The
escalated call re-runs `count_tokens` for the bigger model (the tokenizers differ) and the budget
gate again, and sends the same request; both calls are recorded with their own model, tokens and
cost. A parsed answer that contradicts the facts it was given is unusable too (next paragraph).

**Fact checks.** In live mode every parsed answer goes through a deterministic validator
(`src/ai/fact-checks.ts`) against the context the model was given. The checks only read structured
output fields, never the free text, and are conservative: the diagnosis urgency cannot be `low`
while a temperature or power-loss alarm of the same probe is still open; in a weekly report every
equipment line and every risk names a device of the site (case, accent and spacing insensitive), a
device appears once, there are no more lines than devices, and a `high` or `critical` risk needs a
fact behind it (an alarm in the week, or a daily reading beyond the limits in force); a question
or help answer lists `usedData` only when the context had data. A failing check makes the answer
unusable: the runner escalates once (same path as a schema failure). On the FINAL model (the
escalated call, or when no escalation is possible: `AI_ESCALATION=off`, an Opus primary) the checks
are advisory: a schema-valid answer is never failed. It is kept and stored with status `ok`, the reason
`fact_check:<code>` in `failureReason`, and a warning in the log. A weekly risk with an empty
equipment name (or "local", "geral", "todos os equipamentos", "site") is a site-wide risk and passes the
name check; the weekly prompt and its examples say to use an empty name for it. The context has no
battery or data-gap facts, so `urgent_risk_without_facts` counts alarms (which include offline and
probe-fault codes) and readings beyond the limits. The schema has no structured field for
temperatures, durations, prices or ids, so those are not checked (that would mean parsing free text).
Fixture replay never runs them, and a failed check is never an alarm input: alarms do not depend on
the AI.

**Weekly reports through Message Batches.** With `AI_WEEKLY_BATCH=on` (default, live mode only) the
hourly sweep builds each due site's request exactly as a normal call would (same prompt, schema,
model and effort, the `count_tokens` shrink, the per-tenant budget gate; a tenant over budget gets
its `budget_exceeded` row and no request) and submits them as ONE Message Batch per reported week
through `messages.batches.create`. The request params are the normal ones without the server-side
fallback parameter (not accepted on batches) and with the plain JSON-schema output format. `custom_id`
is the id of an `AiBatchItem` row, never a name. `AiBatch` is platform-level (id, `providerBatchId`
unique, task, week, status, submittedAt, endedAt, requestCount, error; reached only through the system
client, see `ai/ai-batch-directory.ts`); `AiBatchItem` is tenant-owned (site, week, state
`submitted`, `stored` or `fallback`). A repeatable job (`batch-poll`, every 10 minutes) retrieves the
open batches. When one has `ended` its results are streamed: a `succeeded` result is parsed with the
schema and the fact checks, stored and e-mailed (once per site and week: the report row is unique and
the notification rows are idempotent). An `errored`, `expired` or `canceled` result, a missing result,
hands that site to the normal `weekly-site` job on the routed model. Unparseable or cut-off text, or a
failed fact check, is a model-quality failure: the fallback job carries `escalate` and starts on the
next model up with ONE call (with escalation off, or no bigger model, it is the usual single call). A
`refusal` is final: stored as `refused`, no fallback. A batch not ended 24 hours after its submission
is cancelled and then polled until the provider reports it `ended` (at most one more hour; after that
every unstored item falls back), so every `succeeded` result, which the provider bills, is stored
like a normal end. Each item is stored in isolation: a throw is counted on the item, the third in a
row gives up on it (normal fallback) without blocking the others, and an `ended` batch whose items
are not all resolved 24 hours after ending is force-resolved the same way. The batch and item rows are
persisted before `messages.batches.create` is called; if the worker dies in between, the row has no
provider id and after 30 minutes its sites fall back. The provider has no client idempotency key and the
batch listing is not part of the documented surface this uses, so such an orphan batch cannot be
found: residual risk, one batch billed at 50% and ignored. A batch whose submission failed falls back
the same way. The batch request shape (`output_config.format` json_schema) was confirmed with a live
probe on `claude-haiku-5-5`: the batch succeeded and returned valid JSON. The batch budget gate runs when
requests are built, before any of the batch is billed, so the budget can be overshot by up to one
batch at 50% of the price (like the runner's concurrency overshoot, bounded and documented). `AI_WEEKLY_BATCH=off`
restores one normal call per site (batches already in flight are still collected). Batch calls are
billed by the provider at 50% of the standard price on every token kind (input, output, cache write
and cache read), so `prices.ts` halves them and `AiUsage.batch` marks them; the budget gate counts
the discounted cost. Batches finish within 24 hours (most within an hour), so a report can arrive
later than the per-site path would deliver it. Cache hits inside a concurrent batch are best effort.

**Budget.** `AI_TENANT_MONTHLY_BUDGET_USD` (default 5): before each call the worker sums the
tenant's `AiUsage.costUsd` of the calendar month (UTC); at or over the budget the result is stored as
`budget_exceeded` and no call is made. Cost comes from one price table (`src/ai/prices.ts`, kept in
sync with `docs/feasibility.md`): Opus 5.5 4/20 USD per MTok, cache read 0.20, cache write 1.25x
input; Sonnet 5.5 2/10, cache read 0.20; Haiku 5.5 0.10/0.50, cache read 0.01 (Haiku 5.5 costs
0.50/2.50 above 100K-token prompts; the task budgets are at most 12K tokens, so the base rate always
applies, asserted by a test). It is an estimate from the usage the API reports, not an
invoice, and a refused attempt on the fallback chain is billed by the API but not counted. A model
missing from the table (a new release) is estimated at the most expensive entry and logged as a
warning, so it can never slip past the budget; a dated alias (`claude-opus-5-5-2026...`) matches its
entry by prefix. The check reads the spend recorded so far, so calls running at the same time (the
worker runs up to 2) can each pass it: the budget can be overshot by up to the worker concurrency
in calls, never more. A retry after a recorded call re-calls the model but records nothing new
(unique `jobKey`), so such a retry is not counted either.

**Context.** `src/ai/context.ts` (pure builders) with the data loaded by `PrismaAiStore`: device
profile, the limits the device confirmed, daily min/avg/max per probe in the site's local days
(raw SQL with an explicit `"tenantId"`, asserted by a unit test), recent alarms and raw events, and
the triggering event; weekly reports use the week's data of every device of the site. Before a call
`count_tokens` checks the task budget (diagnosis 6,000, weekly 12,000, question 6,000 input tokens);
over it the oldest aggregates, events and alarms are dropped level by level and recounted, and a
context that never fits is stored as `failed` (`context_too_large`). The system prompt is the
stable instruction block (domain knowledge of refrigeration failures, output rules, pt-BR style,
confidence and urgency guide, and two or three short hand-authored synthetic worked examples per task,
validated against the task's schema in a test) with `cache_control`; every date, name, id and number
of a device goes in the user message, after it. The block is byte-stable (a test builds it twice) and
at least 512 tokens per task, the cache minimum of Haiku 5.5, Sonnet 5.5 and Opus 5.5. No cache
saving is claimed: it counts only once an eval run shows cache reads above zero. Names of
sites and equipment and the question are user-controlled: before they enter a prompt, control
characters and newlines become spaces, double quotes become single quotes, and a name is cut at 80
characters (`src/ai/sanitize.ts`).

**Model call.** `AnthropicAiClient` takes the model per call (the runner decides it) and calls
`client.beta.messages.parse` with
`output_config: { effort, format: zodOutputFormat(schema) }` (effort `medium` for diagnoses and weekly
reports, `low` for questions), `max_tokens` 16000, no `thinking`, sampling parameters, tools or
prefill, and, on `claude-opus-5-*`, `betas: ['server-side-fallback-2026-07-01']` with
`fallbacks: 'default'`. `stop_reason` `refusal` or `max_tokens`, or a null `parsed_output`, becomes a
stored failure (after the one escalation described above, except `refusal`). SDK errors are classified most specific first: rate limit, connection and 5xx are
retried by BullMQ (3 attempts, exponential backoff), bad request and authentication fail at once.

**Fixtures and CI.** `AI_MODE=live|fixture|off`, default `off`: a key alone never turns the paid API
on, `live` must be set explicitly (and without a key it is a startup error). `make e2e` exports
`AI_MODE=fixture`; the worker announces its mode and `GET /api/platform/ai-mode` (PLATFORM) returns
`{ mode }`, which the e2e global setup and `ai.spec.ts` check before anything else, failing fast
unless it is `fixture`.
`fixture` (CI and the e2e stack) replays `apps/api/test/fixtures/ai/<task>-<case>.json`, chosen by the
task plus a hash of a small id-free summary of the context; a context without its own fixture gets the
task's generic one, flagged in the result. The generic fixtures are hand-authored
(`"recorded": false`); the named cases were recorded from the live API on 2026-12-11; `pnpm --filter @sentinela/api ai:record` (owner, needs a key) rewrites them with
`"recorded": true`, the model (each case on the model routed to its task, no escalation) and the measured usage; like `ai:eval` it first prints the token count
and estimated cost per case and in total and exits, and only `--yes` makes the calls. CI never
calls the API.

**Eval.** `pnpm --filter @sentinela/api ai:eval` builds the real context of eight scenario cases
(`apps/api/eval/cases`), counts tokens, prints the estimated cost per case and in total, and stops;
with `--yes` it runs them live, checks structure and a rubric (urgency fits the severity, the action
names the equipment or probe, confidence in range, pt-BR), prints the measured cost and writes
`apps/api/eval/results/<date>.md`. `--task <name>` keeps one task's cases; `--models haiku,sonnet,opus`
(aliases or priced ids) runs the same cases on several models and prints a comparison table (pass or
fail per case, tokens, cost, latency) to choose a task's model from measurements; without it each case
runs once on its task's routed model. The estimate and the `--yes` gate always apply. Neither script
runs in CI. `docs/feasibility.md` is updated only from a measured run the owner approves.

## Billing

One subscription per tenant and one invoice per month. The price follows the **number of devices**,
with volume tiers (each extra device costs less), and the invoice shows the breakdown **per site**:

```
Panificadora Fresh — 16 devices
  Unit 1 (Centro)     3 devices
  Unit 2 (Jardins)    5 devices
  Unit 3 (Fábrica)    8 devices
```

- **Checkout configurator:** the customer adds sites and the equipment in each (cold room,
  freezer, display fridge); the configurator suggests how many devices that needs and shows the
  price live. A help panel answers questions (an AI assistant grounded on product docs and pricing,
  with a hand-off to a human through a support request).
- **Device pool:** the subscription buys a number of devices for the tenant. The owner can move
  allocations between sites at any time without changing the price (a freezer moves to another
  unit, a device is replaced). Increasing the total changes the amount from the next invoice;
  decreasing takes effect at the next cycle. Claiming a device fails if the pool is full.
- **Gateway:** payments go through a `PaymentProvider` interface, so the gateway can be replaced.
  The first adapter is Asaas (Pix, boleto, card; recurring subscriptions; webhooks). Development
  uses the Asaas sandbox, CI a local fake, never real money; production credentials exist only
  when there are customers.
- **The API owns** plans, tiers, allocations and subscription state; the gateway is the source of
  truth only for payment events. Webhooks are authenticated, stored before processing and processed
  idempotently (the same event may arrive more than once; a subscription generates many charges).
- Hardware is priced separately (sale or loan) once the physical product exists.

### Billing: model, pool and state

Prices are **marginal volume tiers** stored in the database (`PriceTier`, edited by PLATFORM only and
audited, illustrative until validated with customers): the default is devices 1 to 5 at R$ 49,
6 to 20 at R$ 39 and 21 and up at R$ 29, per device per month, and the price of a pool is the sum over
the tiers its devices fall in. Money is integer BRL cents in the API; the Asaas adapter sends reais
with two decimals.

```
Tenant ──< Site ──< Device
   │         └── SiteAllocation (devices the site may hold; sum <= Subscription.quantity)
   ├── Subscription (1:1, absent = NONE): status, quantity, scheduledQuantity, nextDueDate,
   │     chargedCents (what the gateway bills), pending* (a gateway change in flight), needsAttention
   │     └──< Invoice (one per provider charge, keyed by the provider payment id; per-site snapshot)
   └── pilotDevicePool (set by PLATFORM; the pool of a tenant with no paid subscription)
BillingEvent (platform data): every webhook event, unique provider event id, stored before processing
```

- **Pool.** A claim needs a free slot in the target site's allocation (`409` with a message starting
  `POOL_FULL`); a tenant with no subscription, or a canceled one, is limited by `pilotDevicePool`
  instead. **Before the first invoice is paid** (status PENDING) the claimable pool is
  `min(quantity, max(pilotDevicePool, 3))`: a quantity nobody has paid for does not unlock the whole
  pool. OVERDUE keeps the full quantity, because alarms never stop for a customer that has paid. The
  billing migration sets `pilotDevicePool` to the devices a tenant without a subscription already
  holds, so nobody is blocked by the deploy. Claims, quantity changes, allocation changes and the scheduled decrease all take a row lock
  on the tenant, so two claims for the last slot cannot both pass.
- **Quantity.** Increasing is immediate (allocations and claims) and updates the gateway amount,
  including the charge already generated and unpaid (`updatePendingPayments`). Decreasing is stored as
  `scheduledQuantity`, refused below the devices already claimed, and applied by the billing sweep
  once the current cycle's due date has passed (gateway first, then the database; allocations are
  trimmed from free slots only, and the quantity never goes below what is claimed by then).
  Reallocating between sites never calls the gateway.
- **Gateway calls never run inside a database transaction.** A change that must reach the gateway
  (increase, cancel, scheduled decrease, reprice) has three steps: a short transaction under the
  tenant lock validates and writes an *intent* (`pendingKind`, target, request id; `version` is
  bumped); the gateway is called outside any transaction (10 s timeout); a second short locked
  transaction applies the change if the intent is still ours and stores `chargedCents`, the amount
  the gateway last confirmed. A gateway failure clears the intent and returns the error. If the
  database fails after the gateway accepted, the intent stays and the 10-minute sweep *reconciles*
  it: it writes the amount for the quantity actually stored (or repeats the cancellation), then
  clears the intent, so the gateway never keeps a value the database does not know. While an
  intent younger than a minute exists, another change is a `409`. When a claimed device or a
  concurrent change moves the target during a scheduled decrease, the gateway is put back to the
  stored quantity at once.
- **Checkout** reserves first: a `PENDING` row with no provider ids is written under the tenant
  lock (the unique key per tenant makes a second concurrent checkout a `409` before any gateway
  call), then the customer and subscription are created (the row id travels in the description),
  then the ids are written and the allocations are validated again against the devices claimed
  meanwhile. A refusal releases the reservation; a failed final write cancels the gateway
  subscription (3 attempts) and, if that fails, flags the row `needsAttention`. The sweep flags a
  reservation that never finished after 10 minutes. PLATFORM reads the flags at
  `GET /api/platform/billing/attention` and clears them with
  `POST /api/platform/billing/attention/:tenantId/resolve` once settled at the gateway. A reserved
  row is not a subscription for the pool, the notice or the view, and events that race ahead of it
  are retried by the queue.
- **Price changes.** Editing the tiers changes the price list, not what existing subscriptions are
  billed: they keep `chargedCents` until their next quantity change, or until PLATFORM calls
  `POST /api/platform/pricing/reprice`, which rewrites every PENDING, ACTIVE or OVERDUE subscription
  at the gateway through the same intent and settle steps (audited). The billing page shows what is
  billed and, when it differs, the price the current list would give.
- **Status.** NONE, PENDING (checkout done, nothing paid), ACTIVE, OVERDUE, CANCELED. The status
  follows the invoices, not the order events arrive in, and is recomputed from all of them after every
  payment event: OVERDUE when some charge is overdue and no charge due later has been paid; ACTIVE
  when a charge is paid; PENDING while nothing is paid. An invoice only moves forward (a late OVERDUE
  after RECEIVED changes nothing); `PAYMENT_RESTORED` is the one way back, from CANCELED to PENDING,
  and a late deletion cannot undo it. Events are applied under the tenant lock, so parallel workers
  serialise per tenant (concurrency stays 1 by default). Ordering uses the provider `dateCreated`
  (read as America/Sao_Paulo time, since the Asaas timestamp has no offset) or, when an event has
  none, our receive time, each compared only with its own kind. A payment id that already belongs
  to another tenant is recorded as `payment_owned_by_other_tenant` and never retried. Payment links
  are kept and shown only when `https`. A gateway message shown to a user is capped at 200
  characters with long digit runs and URLs removed. A canceled subscription stays canceled (only a new checkout revives it). **Billing never changes the
  tenant's own status**: OVERDUE shows a notice to every user of the tenant, alarms and e-mails keep
  working, and closing an account after cancellation is a PLATFORM decision.
- **Webhook.** `POST /api/webhooks/asaas` is public and takes no `Origin`; the shared secret in the
  `asaas-access-token` header is compared in constant time and an unset secret refuses everything. The
  event is stored (unique provider event id) before anything else, queued on `billing-events` and
  answered 200; a redelivery answers 200 without being applied twice, an unknown tenant or event type
  is stored and marked processed with a note. The worker applies events; a periodic sweep replays any
  whose queue job was lost.
- **Providers.** `BILLING_PROVIDER=fake` (default) is an in-process gateway used by CI and the e2e
  suite, with test-only hooks that play the provider; `asaas` talks to the Asaas sandbox and must be
  selected explicitly. The configuration refuses the fake in production, any non-sandbox URL
  without `ASAAS_ALLOW_PRODUCTION=true`, and a placeholder webhook token (`dev-only` or `insecure`)
  with `asaas` in every environment.
- **Help.** The checkout assistant is the AI task `help` in the worker (same budget, usage and
  fixtures as the other tasks), grounded on a short product-facts constant and the current tiers; a
  support request is stored and e-mailed to the team.

## Website

The public site lives in the same Next.js app (separate route group): landing page, a calculator
of stock loss when refrigeration fails, pricing (once validated), waitlist and contact form. Leads
are stored in PostgreSQL and notified by e-mail; no third-party form or marketing service. The UI
is Brazilian Portuguese first, with English, through an i18n layer.

## Data flow for one anomaly

1. The device's detector scores each analysis window against the machine's baseline; a sustained
   high score becomes an `ANOMALY_EVENT` (channel, score, threshold, top band; no raw audio) in the
   same outbox as alarm events, and is resent until the server acknowledges it.
2. The event is published over MQTT. The ingest worker acknowledges it, stores an `AlarmEvent` with
   code `ANOMALY` and opens an `ANOMALY` alarm for that device and channel (risk rank 2); the
   matching clear closes it.
3. The alert worker notifies (dashboard immediately; e-mail "Comportamento anormal do compressor
   (som)" or "(vibração)" with the score and its limit, with deduplication).
4. The AI worker builds a bounded context and asks Claude for a structured diagnosis (likely cause,
   urgency, recommended action, confidence), stores it, and attaches it to the alarm (see
   "AI diagnosis, weekly reports and questions"). The notification of step 3 never waits for it; the
   closing e-mail carries the diagnosis when it is there.
