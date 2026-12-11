# Sentinela

![status](https://img.shields.io/badge/status-early%20development-yellow)
[![license](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

Open-source monitoring for refrigeration in small businesses: cold-chain alerts (temperature,
door, power loss) from day one, and compressor health from vibration and sound, with readable
diagnoses written by a language model.

- **Device:** ESP32-S3 with temperature probes, a door sensor, and an accelerometer and
  microphone on the compressor. It learns what "normal" sounds and feels like for each machine and
  detects drift on the chip; raw audio never leaves the device.
- **Platform:** self-hosted. MQTT (Mosquitto), NestJS API and workers (BullMQ, Redis), PostgreSQL
  (Prisma), and a Next.js dashboard. The whole stack runs with one `docker compose up`.
- **AI:** Claude runs in a backend worker, once per event (never per reading), to explain
  anomalies and write maintenance reports. Alarms never depend on it.

> **Status: early development.** Only ticked items work, all of it without hardware. The checklist is the source of truth: an item is
> ticked only when it has tests and CI is green. Hardware results are claimed only after they run
> on hardware, with the date and devices written down.

## Roadmap

**Phase 1: platform, no hardware needed**
- [x] C++ core: telemetry protocol, alarm state machines (temperature with hysteresis, door, power),
      injected clock, host tests with fault injection
- [x] Device simulator publishing over MQTT (the core running on the host), scenario results
      simulated
- [x] Multi-tenant accounts: tenants with several sites, owners, admins scoped to assigned sites,
      employees as contacts without login, invitations by e-mail, shared permission matrix,
      isolation proven by API and Playwright tests
- [x] API: sites, devices, readings, alarms; device claim; per-device broker credentials and ingest
      worker; silent-device alarm
- [x] Alerts: deduplicated e-mail (SMTP; Mailpit in development) with bounded reminders, closing
      e-mail and daily digest, one-click acknowledgement links for employees, live dashboard
- [x] Dashboard (Next.js, Tailwind CSS, shadcn/ui): sites and equipment ordered by risk,
      temperature charts, alarms with acknowledgement, live updates
- [x] Remote threshold configuration from the dashboard to the device (simulated device)
- [x] Temperature log PDF for inspections (limits in force over time, alarms, silences, signature)
- [x] Public website (pt-BR first, English): landing page with a 3D concept of the device, loss
      calculator, waitlist (double opt-in) and contact, stored in the platform's own database
- [x] Monorepo foundation: Docker Compose stack, Makefile, CI with service health and Playwright tests
- [x] End-to-end alarm test in CI (simulator → Mosquitto → worker → database → Mailpit; live
      dashboard)

**Phase 2: compressor health**
- [x] Anomaly detector in the core (per-machine baseline), synthetic faults evaluated in CI, public
      machine-sound recordings evaluated on demand with published results. First run (DCASE 2020 pump,
      2026-12-10): ROC AUC 0.71, precision 0.86, recall 0.09 at the device threshold; see
      [ml/results](ml/results/2026-12-10-dcase2020-pump.md). A threshold sweep chosen on normal
      validation clips only (2026-12-11, [results](ml/results/2026-12-11-dcase2020-pump.md)) keeps
      false alarms under 5% at k = 3 and lifts recall only to 0.15, so the limit is the features, not
      the threshold; the device default stays k = 4. Recall needs work before relying on it.

**Phase 3: AI diagnosis**
- [x] Diagnosis per anomaly event, weekly report, questions about a machine (Claude, in a worker);
      Haiku for diagnoses and questions, Sonnet for weekly reports (batched). CI replays responses
      recorded from the live API on 2026-12-11; a live eval of 8 synthetic cases the same day passed
      8/8 on Haiku and Sonnet and measured about US$ 0.04 per device-month (see
      [eval results](apps/api/eval/results/2026-12-11.md) and [feasibility](docs/feasibility.md)).

**Billing (built for the gateway sandbox; live only with customers)**
- [x] One subscription per tenant priced by device count (volume tiers) with a per-site breakdown,
      checkout configurator with live price and a help assistant, device pool the owner can
      reallocate between sites, payment-provider adapter (Asaas first: Pix, boleto, card),
      idempotent webhooks. Tested in CI with a local fake provider; not yet exercised against the
      Asaas sandbox; no real money

**Phase 4: hardware**
- [ ] ESP32-S3 firmware (Wi-Fi + BLE provisioning), bench tests, pilots

**Later, only with paying customers:** WhatsApp alerts and a WhatsApp bot for employees, production hardware and certification,
hosted offering, native iOS (Swift) and Android (Kotlin) apps.

## Development

Requirements: Docker with Compose v2, Node 24 (see `.nvmrc`) and pnpm (`corepack enable`).

```bash
cp .env.example .env   # local development defaults only
make install           # workspace dependencies
make up                # build and start the stack, wait until healthy
make seed              # development tenants and users (never in production)
```

Every default password in `.env.example` and in the Compose file is for development only. Never
reuse them on a machine other people can reach. The broker's `observer` account, which can read every
device topic, exists only when `ENABLE_MQTT_OBSERVER=1` (set in `.env.example` for development and CI).

The seed creates two tenants: *Panificadora Fresh* (three bakeries; `owner@fresh.example`,
`admin.centro@fresh.example`, `admin.fabrica@fresh.example`) and *Sorveteria Polar*
(`owner@polar.example`), plus a platform operator (`platform@sentinela.example`). All sign in at
http://localhost:3000/login with the development password `sentinela-dev-password`.

| Service | URL |
|---|---|
| Web app (status page) | http://localhost:3000 (pt-BR), http://localhost:3000/en |
| API status | http://localhost:4000/health |
| Mailpit (test inbox) | http://localhost:8025 |
| PostgreSQL, Redis, Mosquitto | ports 5432, 6379, 1883 |

```bash
make lint typecheck test   # static checks and unit tests of every package
make core                  # C++ core: host build and tests, then GCC in Docker
make e2e-install           # once: Playwright browser
make e2e                   # stack checks and browser tests against the running stack
make down                  # stop (make clean also deletes the database volume)
```

CI runs the same targets on every pull request.

## Repository layout

```
apps/web/          Next.js dashboard and public website (landing page, waitlist)
apps/api/          NestJS API and BullMQ workers (alerts, AI, reports, billing webhooks)
apps/ios/          native iOS app (later)
apps/android/      native Android app (later)
core/              portable C++17: protocol, state machines, anomaly detector
firmware/          ESP32-S3 (PlatformIO)
packages/schemas/  shared TypeScript types and MQTT message schemas
ml/                Python: detector evaluation and training
infra/             Docker Compose, Mosquitto, PostgreSQL, Redis, Mailpit
e2e/               Playwright: stack checks and browser tests
docs/              architecture, feasibility, visual identity
```

## Documentation

- [Architecture](docs/architecture.md)
- [Telemetry protocol](docs/protocol.md) and [alarm state machines](docs/state-machines.md)
- [Core and device simulator](core/README.md)
- [Feasibility study: costs, risks, what can be proven without hardware](docs/feasibility.md)
- [Visual identity](docs/brand.md)

## License

[AGPL-3.0](LICENSE) © Gildácio Lopes. Anyone may use, study and modify the code; running a
modified version as a network service requires publishing those changes under the same license.
