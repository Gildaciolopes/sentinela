# infra

Docker Compose stack for development and CI, driven by the root `Makefile`.

| Service | Image | Purpose |
|---|---|---|
| `postgres` | `postgres:17-alpine` | database (schema arrives with multi-tenant accounts) |
| `redis` | `redis:7-alpine` | queues (BullMQ) and cache |
| `mosquitto` | `eclipse-mosquitto:2` | MQTT broker (`mosquitto/mosquitto.conf`) |
| `mailpit` | `axllent/mailpit` | test SMTP server and inbox; no mail leaves the machine |
| `worker` | built from `apps/api/Dockerfile` | device ingestion worker (`node dist/worker.js`) |
| `api` | built from `apps/api/Dockerfile` | NestJS API |
| `web` | built from `apps/web/Dockerfile` | Next.js web app |

Every service has a health check; `make up` waits until all are healthy. Ports and credentials come
from the root `.env` (copy `.env.example`); defaults work without it.

## Broker authentication

Mosquitto runs with the dynamic security plugin and `allow_anonymous false`. The accounts, roles
and ACLs live in `/mosquitto/data/dynamic-security.json` on the `mosquitto-data` volume, so they
survive restarts. `mosquitto/bootstrap.sh` is the container entrypoint: on the first start it
creates the store with the admin account, then on every start it makes the roles and service
accounts match the environment (a changed password in `.env` takes effect on the next
`docker compose up`). Everything is denied by default; each role grants only what it lists.

| Role | Accounts | Allowed |
|---|---|---|
| `device` | one per device, user name = device id | publish `sentinela/v1/d/%u/up` and `.../%u/status`; subscribe and receive `sentinela/v1/d/%u/down` (`%u` is the user name) |
| `ingest` | `MQTT_INGEST_USERNAME` (the worker) | subscribe `sentinela/v1/d/+/up` and `.../+/status`; publish `sentinela/v1/d/+/down` |
| `observer` | `MQTT_OBSERVER_USERNAME` (tests; only when `ENABLE_MQTT_OBSERVER=1`) | subscribe `sentinela/v1/d/#`, no publish |
| `health` | `MQTT_HEALTH_USERNAME` (the API's health client), `MQTT_PROBE_USERNAME` (the compose health check) | publish and subscribe `sentinela/health/#` |
| admin (built in) | `MQTT_ADMIN_USERNAME` | `$CONTROL/dynamic-security/#`; used by the API only |

Device accounts are not created here. When a platform user provisions a device, the API generates
a random password, creates the account and assigns the `device` role through
`$CONTROL/dynamic-security/v1` with the admin account, and shows the password once. The dev seed
(`make seed`) does the same for the four simulator devices with `SEED_DEVICE_PASSWORD`.

The observer exists only when `ENABLE_MQTT_OBSERVER=1` (`.env.example` and CI set it): it reads
every device topic, so it is for development and CI only. With it off, bootstrap does not create
it and disables a leftover one.

**All default passwords in `.env.example` and the Compose defaults are development-only.** Never
reuse them anywhere that is reachable by others.

**One connection per username.** The broker runs with `use_username_as_clientid true`: the client
id is the username, whatever the client sends, so no client can take another's id (and with it the
ingest worker's persistent session). The price is that a second login with the same username
disconnects the first. Hence separate accounts for the API health client and the compose health
check, the ingest worker is a **single instance for now** (scaling later means shared
subscriptions with a distinct username per instance), and `BrokerAdminService` connects on demand
for each command, serializes them and retries when the seed uses the admin account at the same time.
The broker also rejects messages above 1024 bytes (`message_size_limit`; frames are at most 264)
and queues at most 1000 messages per offline session (`max_queued_messages`).

All broker passwords in `.env.example` and the Compose defaults are development placeholders. The
development broker has no TLS; a real deployment terminates TLS in front of it and sets its own
secrets. The broker health check publishes to `sentinela/health/ping` as the health account, so a
healthy broker means authentication works and the bootstrap finished.

To reset the broker accounts in development, remove the volume
(`docker volume rm <project>_mosquitto-data`, or `make clean`) and start again.

**Changing `MQTT_ADMIN_PASSWORD`** after the first start needs that reset: the admin account is
written into the store once, so the broker keeps the old password and bootstrap can no longer log
in (it prints a hint when that happens). The other accounts follow `.env` on every start.
