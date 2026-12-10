import { z } from 'zod';
import { ConfigResultSchema, DeviceConfigBaseSchema, validateDeviceConfig } from './protocol.js';

/** Remote threshold configuration as served by the API (see docs/architecture.md). */

const isoDate = z.iso.datetime();
const version = z.number().int().min(0);

export const DeviceConfigStateSchema = z.enum(['applied', 'pending', 'rejected', 'none']);
export type DeviceConfigState = z.infer<typeof DeviceConfigStateSchema>;

export const DeviceConfigViewSchema = z.object({
  /** The configuration the owner wants; version 0 = the device's factory defaults (no row yet). */
  desired: DeviceConfigBaseSchema.extend({
    version,
    updatedAt: isoDate.nullable(),
    updatedBy: z.string().nullable(),
  }),
  applied: z.object({ version, appliedAt: isoDate }).nullable(),
  lastResult: z.object({ version, result: ConfigResultSchema, at: isoDate }).nullable(),
  /**
   * applied: the device runs the desired version; rejected: it refused the desired version;
   * pending: waiting for the device; none: never configured (factory defaults).
   */
  state: DeviceConfigStateSchema,
  /** Whether the device has a door sensor (the door limit only means something then). */
  hasDoor: z.boolean(),
});
export type DeviceConfigView = z.infer<typeof DeviceConfigViewSchema>;

/** PUT body: the full configuration, validated with the protocol ranges. */
export const UpdateDeviceConfigSchema = DeviceConfigBaseSchema.extend({
  /**
   * The desired version the form was loaded with. When present and not the current one, the save
   * is refused with 409 (someone else saved meanwhile).
   */
  expectedVersion: version.optional(),
}).superRefine((body, ctx) => {
  for (const issue of validateDeviceConfig(body)) {
    ctx.addIssue({
      code: 'custom',
      path: issue.path.split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : s)),
      message: issue.message,
    });
  }
});
export type UpdateDeviceConfig = z.infer<typeof UpdateDeviceConfigSchema>;
