import { z } from 'zod';
import { AlarmCodeSchema, AlarmSchema, AlarmStateSchema } from './devices.js';

/** Alarm acknowledgement, signed e-mail links and live alarm updates. */

export const AckChannelSchema = z.enum(['DASHBOARD', 'EMAIL_LINK']);
export type AckChannel = z.infer<typeof AckChannelSchema>;

const isoDate = z.iso.datetime();

export const AlarmAckSchema = z.object({
  ackedAt: isoDate,
  channel: AckChannelSchema,
  /** Name of the user or employee who acknowledged. */
  byName: z.string(),
  byKind: z.enum(['user', 'employee']),
  note: z.string().nullable(),
});
export type AlarmAck = z.infer<typeof AlarmAckSchema>;

/** An alarm as listed in the dashboard, with its acknowledgement when there is one. */
export const AlarmWithAckSchema = AlarmSchema.extend({ ack: AlarmAckSchema.nullable() });
export type AlarmWithAck = z.infer<typeof AlarmWithAckSchema>;

export const AckAlarmSchema = z.object({ note: z.string().trim().max(500).optional() });
export type AckAlarm = z.infer<typeof AckAlarmSchema>;

/** Public view of an acknowledgement link (no tenant data beyond the alarm itself). */
export const AckLinkViewSchema = z.object({
  siteName: z.string(),
  deviceName: z.string(),
  code: AlarmCodeSchema,
  channel: z.number().int().min(0).max(3),
  state: AlarmStateSchema,
  openedAt: isoDate,
  closedAt: isoDate.nullable(),
  timezone: z.string(),
  peakValue: z.number().nullable(),
  threshold: z.number().nullable(),
  recipientName: z.string(),
  /** Set when the alarm was already acknowledged (by anyone). */
  ack: AlarmAckSchema.nullable(),
});
export type AckLinkView = z.infer<typeof AckLinkViewSchema>;

export const ACK_TOKEN_TTL_HOURS = 72;

/** One Server-Sent Event on `GET /api/alarms/stream` (`event: alarm`, JSON data). */
export const AlarmStreamEventSchema = z.object({
  type: z.enum(['opened', 'closed', 'acknowledged']),
  alarm: AlarmWithAckSchema,
});
export type AlarmStreamEvent = z.infer<typeof AlarmStreamEventSchema>;
export const AlarmWithAckListSchema = z.object({ alarms: z.array(AlarmWithAckSchema) });

/** `GET /api/alarms/count?state=open`: how many alarms are open within the caller's scope. */
export const AlarmCountSchema = z.object({ open: z.number().int().nonnegative() });
export type AlarmCount = z.infer<typeof AlarmCountSchema>;
