# packages/schemas

Shared zod schemas and TypeScript types for every payload that crosses a process boundary (REST,
MQTT, queue jobs). Both sides validate at runtime.

| Module | Contents |
|---|---|
| `health` | `SystemStatusSchema` (API `GET /health`), `WebStatusSchema` (web `/api/status`), `deriveOverall()` |
| `protocol` | Binary telemetry codec per `docs/protocol.md`: `crc16CcittFalse`, `encodeFrame`/`decodeFrame`, streaming `FrameParser`, `decodeMessage` (`HelloSchema`, `TelemetrySchema`, `AlarmEventSchema`), `encodeAck`, `formatFrame`, MQTT topic helpers |

```bash
pnpm --filter @sentinela/schemas build   # emits dist/ used by the apps
pnpm --filter @sentinela/schemas test
```
