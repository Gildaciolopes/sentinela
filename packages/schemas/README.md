# packages/schemas

Shared zod schemas and TypeScript types for every payload that crosses a process boundary (REST,
MQTT, queue jobs). Both sides validate at runtime.

| Module | Contents |
|---|---|
| `health` | `SystemStatusSchema` (API `GET /health`), `WebStatusSchema` (web `/api/status`), `deriveOverall()` |

```bash
pnpm --filter @sentinela/schemas build   # emits dist/ used by the apps
pnpm --filter @sentinela/schemas test
```
