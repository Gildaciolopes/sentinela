# apps/api

NestJS API for Sentinela (ESM, Express platform). Later phases add the BullMQ workers, MQTT ingest,
alarms and notifications, AI diagnosis (Anthropic SDK in a worker), PDF reports and Prisma on
PostgreSQL.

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
- Graceful shutdown on SIGTERM/SIGINT (closes the pg pool, Redis and MQTT clients).

Prisma replaces the `pg` check in F3; per-device MQTT credentials arrive with ingest.

## Environment

| Variable       | Default | Notes                                              |
| -------------- | ------- | -------------------------------------------------- |
| `PORT`         | `4000`  |                                                    |
| `DATABASE_URL` | none    | e.g. `postgresql://user:pass@localhost:5432/db`    |
| `REDIS_URL`    | none    | e.g. `redis://localhost:6379`                      |
| `MQTT_URL`     | none    | e.g. `mqtt://localhost:1883`                       |

Invalid or missing values stop the process at startup with a message that names the variables but
never prints their values. See `.env.example` at the repository root for local defaults.

## Run

```bash
pnpm install
pnpm --filter @sentinela/schemas build
pnpm --filter @sentinela/api dev         # watch mode (tsx)
pnpm --filter @sentinela/api build && pnpm --filter @sentinela/api start
pnpm --filter @sentinela/api test
```

Docker (build context is the repository root):

```bash
docker build -f apps/api/Dockerfile -t sentinela-api:dev .
docker run --rm -p 4000:4000 -e DATABASE_URL=... -e REDIS_URL=... -e MQTT_URL=... sentinela-api:dev
```

Compose wiring lives in `infra/`.
