import { z } from 'zod';

/** Dependencies checked by the API status endpoint, in report order. */
export const SERVICE_NAMES = ['postgres', 'redis', 'mqtt'] as const;

export const ServiceNameSchema = z.enum(SERVICE_NAMES);
export type ServiceName = z.infer<typeof ServiceNameSchema>;

export const ServiceStateSchema = z.enum(['up', 'down']);
export type ServiceState = z.infer<typeof ServiceStateSchema>;

export const ServiceStatusSchema = z
  .object({
    name: ServiceNameSchema,
    state: ServiceStateSchema,
    latencyMs: z.number().nonnegative().nullable(),
    error: z.string().max(200).optional(),
  })
  .refine((s) => (s.state === 'up' ? s.latencyMs !== null : s.latencyMs === null), {
    message: 'latencyMs must be a number when up and null when down',
    path: ['latencyMs'],
  });
export type ServiceStatus = z.infer<typeof ServiceStatusSchema>;

export const OverallStatusSchema = z.enum(['ok', 'degraded']);
export type OverallStatus = z.infer<typeof OverallStatusSchema>;

/** `ok` only when every service is up. */
export function deriveOverall(services: readonly Pick<ServiceStatus, 'state'>[]): OverallStatus {
  return services.length > 0 && services.every((s) => s.state === 'up') ? 'ok' : 'degraded';
}

export const SystemStatusSchema = z
  .object({
    status: OverallStatusSchema,
    version: z.string().min(1),
    timestamp: z.iso.datetime(),
    services: z.array(ServiceStatusSchema).length(SERVICE_NAMES.length),
  })
  .refine((s) => s.services.every((svc, i) => svc.name === SERVICE_NAMES[i]), {
    message: `services must list ${SERVICE_NAMES.join(', ')} in order`,
    path: ['services'],
  })
  .refine((s) => s.status === deriveOverall(s.services), {
    message: 'status must be ok iff every service is up',
    path: ['status'],
  });
export type SystemStatus = z.infer<typeof SystemStatusSchema>;

/** Response of the web app's `/api/status` route handler. */
export const WebStatusSchema = z.discriminatedUnion('reachable', [
  z.object({ reachable: z.literal(true), system: SystemStatusSchema }),
  z.object({ reachable: z.literal(false) }),
]);
export type WebStatus = z.infer<typeof WebStatusSchema>;
