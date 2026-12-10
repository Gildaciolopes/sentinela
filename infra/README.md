# infra

Docker Compose stack for development and CI, driven by the root `Makefile`.

| Service | Image | Purpose |
|---|---|---|
| `postgres` | `postgres:17-alpine` | database (schema arrives with multi-tenant accounts) |
| `redis` | `redis:7-alpine` | queues (BullMQ) and cache |
| `mosquitto` | `eclipse-mosquitto:2` | MQTT broker (`mosquitto/mosquitto.conf`) |
| `mailpit` | `axllent/mailpit` | test SMTP server and inbox; no mail leaves the machine |
| `api` | built from `apps/api/Dockerfile` | NestJS API |
| `web` | built from `apps/web/Dockerfile` | Next.js web app |

Every service has a health check; `make up` waits until all are healthy. Ports and credentials come
from the root `.env` (copy `.env.example`); defaults work without it.

The broker accepts anonymous clients for now. Per-device credentials and ACLs come with device
ingestion, before any real device connects.
