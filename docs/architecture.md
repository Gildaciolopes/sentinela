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
- **Monolith first.** One NestJS application with modules (devices, telemetry, alarms, notifications,
  AI, reports, accounts) and separate worker processes from the same codebase.

## Components

| Path | Responsibility |
|---|---|
| `core/` | Message codec, alarm machines (temperature with hysteresis and minimum duration, door, power), anomaly detector, C API |
| `firmware/` | ESP32-S3 adapters: sensors, Wi-Fi/MQTT, BLE provisioning, OTA |
| `apps/api/` | REST API, MQTT ingest, alarm and notification pipeline, AI and report workers |
| `apps/web/` | Dashboard (sites, devices, live readings, alarms, reports) and public website |
| `packages/schemas/` | Shared types and validation for API payloads and MQTT messages |
| `ml/` | Offline evaluation of the detector on public datasets and bench recordings |
| `infra/` | Docker Compose services and configuration |

## Data flow for one anomaly

1. The device's detector scores each analysis window against the machine's baseline; a sustained
   high score becomes an `anomaly` event with its features.
2. The event is published over MQTT, stored, and queued.
3. The alert worker notifies (dashboard immediately; e-mail with deduplication).
4. The AI worker builds a bounded context and asks Claude for a structured diagnosis (likely cause,
   urgency, recommended action, confidence), stores it, and attaches it to the alarm.
