import type { AlarmAck, AlarmWithAck } from '@sentinela/schemas';
import type { AckChannel, AlarmCode } from '../generated/prisma/enums.js';

export interface AckColumns {
  ackedAt: Date | null;
  ackedByUserId: string | null;
  ackedByEmployeeId: string | null;
  ackedByName: string | null;
  ackChannel: AckChannel | null;
  ackNote: string | null;
}

/** The acknowledgement of an alarm row, or null while it has none. */
export function toAck(a: AckColumns): AlarmAck | null {
  if (!a.ackedAt) return null;
  const channel = a.ackChannel ?? 'DASHBOARD';
  return {
    ackedAt: a.ackedAt.toISOString(),
    channel,
    byName: a.ackedByName ?? '-',
    // A deleted employee leaves neither id behind; the channel then tells which it was.
    byKind: a.ackedByUserId
      ? 'user'
      : a.ackedByEmployeeId
        ? 'employee'
        : channel === 'EMAIL_LINK'
          ? 'employee'
          : 'user',
    note: a.ackNote,
  };
}

export interface AlarmRow extends AckColumns {
  id: string;
  siteId: string;
  deviceId: string;
  code: AlarmCode;
  channel: number;
  state: 'OPEN' | 'CLOSED';
  openedAt: Date;
  closedAt: Date | null;
  peakValue: number | null;
  threshold: number | null;
  device: { name: string };
}

export const toAlarm = (a: AlarmRow): AlarmWithAck => ({
  id: a.id,
  siteId: a.siteId,
  deviceId: a.deviceId,
  deviceName: a.device.name,
  // UNKNOWN codes are kept as raw events only and never open an alarm.
  code: a.code as AlarmWithAck['code'],
  channel: a.channel,
  state: a.state,
  openedAt: a.openedAt.toISOString(),
  closedAt: a.closedAt?.toISOString() ?? null,
  peakValue: a.peakValue,
  threshold: a.threshold,
  ack: toAck(a),
});

export const WITH_DEVICE = { device: { select: { name: true } } } as const;
