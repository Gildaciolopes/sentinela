import { z } from 'zod';
import { DeviceIdSchema } from './protocol.js';

/** Devices, readings and alarms as served by the API (see docs/architecture.md). */

const id = z.string().min(1).max(64);
const isoDate = z.iso.datetime();

export const STORED_ALARM_CODES = [
  'TEMP_HIGH',
  'TEMP_LOW',
  'PROBE_FAULT',
  'DOOR_OPEN',
  'POWER_LOSS',
  'DEVICE_SILENT',
  'ANOMALY',
] as const;
export const AlarmCodeSchema = z.enum(STORED_ALARM_CODES);
export type AlarmCode = z.infer<typeof AlarmCodeSchema>;
export const AlarmStateSchema = z.enum(['OPEN', 'CLOSED']);
export type AlarmState = z.infer<typeof AlarmStateSchema>;

export const LastReadingSchema = z.object({
  receivedAt: isoDate,
  /** Four probe slots in °C; null = no reading. */
  tempsC: z.array(z.number().nullable()).length(4),
  door: z.enum(['closed', 'open']).nullable(),
  power: z.enum(['mains', 'battery']),
});
export type LastReading = z.infer<typeof LastReadingSchema>;

export const DeviceSummarySchema = z.object({
  id,
  deviceId: DeviceIdSchema,
  name: z.string(),
  siteId: id,
  online: z.boolean(),
  lastSeenAt: isoDate.nullable(),
  fwVersion: z.string().nullable(),
  lastReading: LastReadingSchema.nullable(),
  openAlarms: z.number().int().nonnegative(),
});
export type DeviceSummary = z.infer<typeof DeviceSummarySchema>;
export const DeviceListSchema = z.object({ devices: z.array(DeviceSummarySchema) });

const deviceName = z.string().trim().min(1).max(80);

export const ClaimDeviceSchema = z.object({
  deviceId: DeviceIdSchema,
  claimCode: z.string().trim().min(6).max(64),
  siteId: id,
  name: deviceName,
});
export type ClaimDevice = z.infer<typeof ClaimDeviceSchema>;
export const UpdateDeviceSchema = z.object({ name: deviceName });
export type UpdateDevice = z.infer<typeof UpdateDeviceSchema>;

export const ReadingSchema = z.object({
  receivedAt: isoDate,
  deviceTime: isoDate.nullable(),
  tempsC: z.array(z.number().nullable()).length(4),
  door: z.enum(['closed', 'open']).nullable(),
  power: z.enum(['mains', 'battery']),
  batteryMv: z.number().int().nonnegative(),
});
export type Reading = z.infer<typeof ReadingSchema>;
export const ReadingListSchema = z.object({ readings: z.array(ReadingSchema) });
export const ReadingQuerySchema = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
});
export type ReadingQuery = z.infer<typeof ReadingQuerySchema>;

export const AlarmSchema = z.object({
  id,
  siteId: id,
  deviceId: id,
  deviceName: z.string(),
  code: AlarmCodeSchema,
  channel: z.number().int().min(0).max(3),
  state: AlarmStateSchema,
  openedAt: isoDate,
  closedAt: isoDate.nullable(),
  /** °C for temperature codes, minutes for DOOR_OPEN, null otherwise. */
  peakValue: z.number().nullable(),
  threshold: z.number().nullable(),
});
export type Alarm = z.infer<typeof AlarmSchema>;
export const AlarmListSchema = z.object({ alarms: z.array(AlarmSchema) });
export const AlarmQuerySchema = z.object({
  state: z
    .enum(['open', 'closed', 'OPEN', 'CLOSED'])
    .transform((s) => s.toUpperCase() as AlarmState)
    .optional(),
  siteId: id.optional(),
  /** One device's alarms; the device must be in the caller's scope (404 / 403 otherwise). */
  deviceId: id.optional(),
  code: AlarmCodeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type AlarmQuery = z.infer<typeof AlarmQuerySchema>;

export const AlarmHistoryEventSchema = z.object({
  kind: z.enum(['RAISE', 'CLEAR']),
  value: z.number().nullable(),
  deviceTime: isoDate.nullable(),
  receivedAt: isoDate,
});
export const AlarmDetailSchema = AlarmSchema.extend({ events: z.array(AlarmHistoryEventSchema) });
export type AlarmDetail = z.infer<typeof AlarmDetailSchema>;

export const ProvisionDeviceSchema = z.object({
  deviceId: DeviceIdSchema.optional(),
  probeCount: z.number().int().min(1).max(4),
  hasDoor: z.boolean(),
});
export type ProvisionDevice = z.infer<typeof ProvisionDeviceSchema>;
/** Returned once at provisioning; only hashes are stored. */
export const ProvisionedDeviceSchema = z.object({
  deviceId: DeviceIdSchema,
  mqttPassword: z.string().min(16),
  claimCode: z.string().min(6),
});
export type ProvisionedDevice = z.infer<typeof ProvisionedDeviceSchema>;
