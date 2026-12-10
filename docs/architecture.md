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

Enforcement, in layers:

1. **Policy service** in the API: `scope*()` helpers return the `where` filter for the current user
   (`{}` for `PLATFORM`, the tenant for `OWNER`, tenant plus assigned site IDs below that, a
   match-nothing filter for a user without a tenant); `assertCan…()` helpers check actions on a
   resource. NestJS guards and decorators (`@RequirePermission(...)`, `@CurrentUser()`) wrap
   controllers.
2. **Tenant safety net** in the data layer: a Prisma client extension refuses queries on
   tenant-owned models without a tenant filter, so a forgotten scope fails in tests instead of
   leaking data.
3. **Responses**: a resource of another tenant answers `404` (its existence is not revealed); a
   resource of the same tenant outside the user's sites answers `403`.
4. **Tenant and subscription status** gate access: a `SUSPENDED` or `CANCELED` tenant cannot use
   the dashboard; an `OVERDUE` subscription shows a notice. Alarms and alerts keep working until the
   tenant is cancelled.
5. **Tests**: API end-to-end tests and Playwright tests prove that tenant A cannot list, open or
   modify tenant B's data, that an admin cannot reach an unassigned site, and that an
   acknowledgement link works only for its own alarm and expires. They run in CI.

Authentication uses Better Auth (open source, self-hosted, email and password), with public
sign-up disabled: an owner is created when a tenant is onboarded or subscribes, and owners and
admins invite users, who set their password through an e-mailed link. Devices authenticate to
Mosquitto with per-device credentials and ACLs limited to their own topics; the server maps
device → site → tenant, so a device can never publish into another tenant's data.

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

## Website

The public site lives in the same Next.js app (separate route group): landing page, a calculator
of stock loss when refrigeration fails, pricing (once validated), waitlist and contact form. Leads
are stored in PostgreSQL and notified by e-mail; no third-party form or marketing service. The UI
is Brazilian Portuguese first, with English, through an i18n layer.

## Data flow for one anomaly

1. The device's detector scores each analysis window against the machine's baseline; a sustained
   high score becomes an `anomaly` event with its features.
2. The event is published over MQTT, stored, and queued.
3. The alert worker notifies (dashboard immediately; e-mail with deduplication).
4. The AI worker builds a bounded context and asks Claude for a structured diagnosis (likely cause,
   urgency, recommended action, confidence), stores it, and attaches it to the alarm.
