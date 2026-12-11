# Feasibility study

Sentinela is a monitor for refrigeration equipment in small businesses (cold rooms, commercial
freezers and fridges in bakeries, butcher shops, ice-cream shops, small markets). It does two
jobs:

1. **Cold-chain alerts, from day one:** temperature out of range, door left open, power loss,
   with a log that can be shown to a health inspector.
2. **Compressor health:** a vibration and sound sensor on the compressor learns what "normal" is
   for that machine and flags drift before it fails; a language model turns the trend into a
   readable diagnosis and maintenance report.

This document records what the product needs, what it costs, what can be proven without hardware,
and what could sink it. Figures marked *estimate* are planning numbers, not quotes; they are
checked before money is spent.

## 1. Scope by phase

| Phase | Delivers | Hardware needed |
|---|---|---|
| 0. Validation | Interviews with shop owners and refrigeration technicians | none |
| 1. Platform without hardware | Core (C++) + device simulator, MQTT, API, alerts by e-mail and on the dashboard, temperature log PDF, CI, Docker Compose | none |
| 2. Compressor health | Anomaly detector in the core, validated in CI on public machine-sound recordings and on synthetic faults | none |
| 3. AI diagnosis | Claude in a backend worker: diagnosis per anomaly event, weekly report, questions about a machine | none |
| 3b. Website and billing | Landing page with waitlist (helps validation), plans and subscriptions against the Asaas sandbox | none |
| 4. Bench and pilots | ESP32-S3 prototype on a bench (fan with an unbalanced blade, home fridge compressor), then 3–5 real shops | prototype kit |
| 5. Commercial | WhatsApp alerts, physical product (PCB, enclosure, certification), hosting, native apps (Swift, Kotlin) | production units |

Phases 0–3 cost nothing beyond a computer and a small amount of API usage. Phase 5 starts only
when paying customers exist.

## 2. Hardware

### Prototype (phase 4), *estimate*, Brazilian marketplaces, late 2026

| Part | Role | R$ |
|---|---|---:|
| ESP32-S3 DevKitC (N16R8: 16 MB flash, 8 MB PSRAM) | MCU, Wi-Fi + BLE, DSP/vector instructions | 60–90 |
| 2 × DS18B20 waterproof probes | cold-room / freezer temperature | 20–40 |
| Magnetic reed switch | door open/closed | 8–15 |
| INMP441 I2S MEMS microphone | compressor sound | 20–30 |
| MPU6050 or ADXL345 accelerometer | compressor vibration | 10–25 |
| 5 V supply + supercapacitor or small Li-ion with charger | power, and "power lost" message | 25–50 |
| IP65 box, cable glands, connectors | enclosure for humid, cold places | 25–50 |
| **Total per prototype** | | **≈ 170–300** |

A beginner ESP32 kit (board, breadboard, sensors) is useful for learning and for the first bench
tests, but it does not include the S3, the I2S microphone or the accelerometer.

### Production unit (phase 5), *estimate*

Custom PCB around a pre-certified ESP32-S3 module, same sensors, enclosure, supply and packaging,
assembled in small batches (tens of units): planning figure **R$ 150–250 per unit**, falling with
volume. To be replaced by real quotes (PCB assembly service, enclosure supplier) before pricing.

## 3. Software infrastructure

Self-hosted and open source wherever possible, so that running costs stay near zero until there
are customers.

| Component | Choice | License | Cost |
|---|---|---|---|
| MQTT broker | Eclipse Mosquitto | EPL-2.0 / EDL-1.0 | free |
| API + workers | NestJS, BullMQ | MIT | free |
| Queue / cache | Redis (or Valkey) | BSD / open | free |
| Database | PostgreSQL (+ TimescaleDB extension when the data grows) | PostgreSQL / Apache-2.0 for the community features used | free |
| ORM | Prisma | Apache-2.0 | free |
| Web | Next.js, Tailwind CSS, shadcn/ui | MIT | free |
| E-mail (dev) | Mailpit in Docker Compose | MIT | free |
| E-mail (pilot) | Gmail SMTP with an app password | n/a | free, within limits below |
| AI | Anthropic API (Claude) | n/a | pay per use (section 4) |
| Payments | Asaas (sandbox in development and CI) | n/a | free to build and test; production fees per transaction, to be checked on Asaas's pricing page before launch |
| Hosting (pilot) | one small VPS running the same Docker Compose | n/a | ≈ R$ 30–60/month, *estimate* |

**Why not EMQX:** from version 5.9 (May 2025) EMQX moved to the Business Source License, which
does not allow embedding it in a product sold to third parties or offering it as a hosted service
without a commercial license. Mosquitto has no such restriction and is enough for thousands of
devices on one node.

**Gmail SMTP limits:** a free Gmail account can send to about 500 recipients per rolling 24 hours,
with at most 100 recipients per message over SMTP (figures from third-party guides; Google
enforces them dynamically). That is plenty for a pilot if alerts are deduplicated: one e-mail when
an alarm starts, reminders at a bounded interval, one when it clears, and a daily digest for
everything non-urgent. Exceeding the limit returns `550 5.4.5`; the worker must back off and keep
the alert visible on the dashboard. WhatsApp (Meta Cloud API) is a phase-5 item, added once a
customer pays for it.

## 4. Claude cost per device

Claude is called **per event, never per reading**, from a backend worker that holds the API key
(never the device, never a mobile app). The alarm itself never depends on Claude: the state
machine raises it; Claude explains it seconds later.

### Workload per device per month (assumption)

| Call | Count | Input tokens | Output tokens (incl. thinking) |
|---|---:|---:|---:|
| Anomaly diagnosis (machine profile, 30-day trend aggregates, recent events) | 4 | 3,000 | 1,500 |
| Weekly maintenance report | 4 | 6,000 | 2,000 |
| Questions about a machine (chat) | 10 | 4,000 | 1,000 |
| **Total** | 18 | **76,000** | **24,000** |

### Cost with list prices (Anthropic API, per million tokens, as of late 2026)

| Model | Input / output $ per MTok | Cost per device-month | ≈ R$ (US$ 1 = R$ 5.50, adjust) |
|---|---|---:|---:|
| Claude Opus 5.5 (`claude-opus-5-5`) | 4.00 / 20.00 | US$ 0.78 | R$ 4.30 |
| Claude Sonnet 5.5 (`claude-sonnet-5-5`) | 2.00 / 10.00 | US$ 0.39 | R$ 2.15 |
| Claude Haiku 5.5 (`claude-haiku-5-5`) | 0.10 / 0.50 | US$ 0.02 | R$ 0.11 |

A heavy user (five times the workload above) on Opus 5.5 costs about US$ 3.90 per device-month.

**With per-task routing (measured on 2026-12-11).** The worker sends diagnoses and questions to
Haiku 5.5 and the weekly report to Sonnet 5.5 (`AI_MODEL_*`, see `docs/architecture.md`). A live
`ai:eval --models haiku,sonnet,opus` run over the 8 evaluation cases
([apps/api/eval/results/2026-12-11.md](../apps/api/eval/results/2026-12-11.md)) passed 8/8 cases on
Haiku, 8/8 on Sonnet and 7/8 on Opus (one failed check on the freezing case), for US$ 0.30 in
total. Measured per call, with the system prompt written to the cache (no cache hit, the
pessimistic case for calls that are hours apart): a Haiku diagnosis cost up to US$ 0.0017, a Haiku
answer to a question about US$ 0.0006 and a Sonnet weekly report about US$ 0.016 (US$ 0.008 through
the Message Batches API, which the worker uses by default). Scaled to the workload counts above
(4 diagnoses, 4 weekly reports, 10 questions), that is about **US$ 0.04 per device-month** with
batches and US$ 0.08 without, against the US$ 0.78 of everything on Opus 5.5. Limits: the 8 cases
are synthetic contexts, real contexts may be longer, and each escalated call adds one call at the
next model's price. Re-run the eval after changing prompts or models.

The model table above assumes no cache hits. In the eval run, calls within a few minutes of each
other read the cached system prompt (about 4,200 tokens for diagnoses), so bursts of alarms cost
less than the figures above. Per-task models and batches for weekly reports are already counted
in the measured figure. Prices change; re-check the official pricing page before quoting a
customer.

**Conclusion:** even at the most capable model the AI costs a few reais per device per month,
small next to any plausible subscription (vendors of comparable compressor monitoring quote
US$ 15–40 per unit per month, vendor-reported). AI cost is not what decides viability.

## 5. What can be proven without hardware

| Claim | How it is proven in CI |
|---|---|
| Protocol and state machines are correct | C++ unit tests with an injected clock, every transition, fixed seeds |
| Telemetry survives a bad network | Seeded fault-injection link (drop, duplicate, reorder, corrupt) between a device simulator and the backend |
| Alerts fire, deduplicate and clear | End-to-end tests: simulated device → Mosquitto → API/worker → Mailpit and dashboard, in Docker Compose |
| The anomaly detector works | Run on public machine-sound recordings with labelled normal/abnormal clips (for example MIMII from the DCASE challenges; check each dataset's license) and on synthetic faults; report precision/recall per machine type |
| Claude integration is robust | Recorded fixtures for unit tests (no API calls in CI); a small evaluation set run on demand, with cost measured |
| The temperature log PDF is right | Golden-file tests on generated reports |

What needs hardware, and stays labelled until it runs: sensor accuracy and calibration, mounting
of the vibration sensor, Wi-Fi in a metal cold room, power-loss behaviour, and anything about real
compressors.

## 6. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| False alarms | Owners mute or uninstall | Per-machine baseline, hysteresis and minimum durations, alert budget per day, every alarm explained; measure false-alarm rate in pilots |
| Missed alarm (network or server down) | Spoiled stock, lost trust | Device watchdog on the server ("no data for N minutes" is an alarm), offline buffering on the device, health checks and backups, honest SLA |
| Compressor failures are rare | Little data to validate predictions | Public datasets, faults induced on a bench, technician labels collected from day one; sell cold-chain alerts first so value does not depend on predictions |
| Metal cold rooms block Wi-Fi | Device offline | External antenna module or probe cable through the wall; test in pilots |
| Gmail SMTP limits or blocking | Alerts not delivered by e-mail | Deduplication and digests, dashboard as primary channel, switch to a self-hosted SMTP relay or WhatsApp when paid |
| Liability (spoiled goods) | Legal exposure | Clear terms: the product is an additional alert, not a guarantee; keep logs |
| Radio certification (Anatel) and electrical safety | Cannot sell legally | Pre-certified module, certified power supply, budget certification in phase 5 |
| Data protection (LGPD) | Fines, loss of trust | Collect the minimum, raw audio never leaves the device, data export and deletion |
| Competition (Tractian and others) | Price pressure | Focus on small businesses and refrigeration, low price, technician channel, open source core |
| Licensing of dependencies | Cannot sell | Prefer permissive or OSI licenses; avoid source-available components (reason Mosquitto replaced EMQX) |

## 7. Go / no-go after validation

Continue past phase 1 into pilots only if, out of the interviews (`5 shop owners, 2 technicians`
at least):

- at least 3 owners report a loss or near miss from refrigeration in the last 2 years;
- at least 2 say they would pay a monthly fee in a range that covers hardware and running costs;
- at least 1 technician would install or recommend it.

Otherwise, keep the project as an open-source portfolio piece and revisit the entry point (for
example another vertical with the same compressor-health core).
