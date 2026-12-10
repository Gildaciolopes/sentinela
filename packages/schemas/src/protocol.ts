import { z } from 'zod';

/** Telemetry protocol codec; the contract is docs/protocol.md. Browser-safe (no Buffer). */

export const SOF = 0xa5;
export const VER = 0x01;
export const MAX_PAYLOAD = 256;
export const HEADER_SIZE = 6;
export const OVERHEAD = 8; // header + CRC
export const NO_READING = -32768;
export const PROBE_SLOTS = 4;

export const MSG_HELLO = 0x01;
export const MSG_TELEMETRY = 0x02;
export const MSG_ALARM_EVENT = 0x03;
export const MSG_ANOMALY_EVENT = 0x04;
export const MSG_ACK = 0x80;

export const MESSAGE_TYPE_NAMES: Readonly<Record<number, string>> = {
  [MSG_HELLO]: 'HELLO',
  [MSG_TELEMETRY]: 'TELEMETRY',
  [MSG_ALARM_EVENT]: 'ALARM_EVENT',
  [MSG_ANOMALY_EVENT]: 'ANOMALY_EVENT',
  [MSG_ACK]: 'ACK',
};

export const PAYLOAD_LENGTH = {
  [MSG_HELLO]: 12,
  [MSG_TELEMETRY]: 26,
  [MSG_ALARM_EVENT]: 24,
  [MSG_ACK]: 8,
} as const;

export const ALARM_CODES = {
  TEMP_HIGH: 1,
  TEMP_LOW: 2,
  PROBE_FAULT: 3,
  DOOR_OPEN: 4,
  POWER_LOSS: 5,
} as const;
export const ALARM_NAMES = [
  'TEMP_HIGH',
  'TEMP_LOW',
  'PROBE_FAULT',
  'DOOR_OPEN',
  'POWER_LOSS',
] as const;
export const AlarmNameSchema = z.enum(ALARM_NAMES);
export type AlarmName = z.infer<typeof AlarmNameSchema>;

export const KIND_RAISE = 1;
export const KIND_CLEAR = 2;
export const AlarmKindSchema = z.enum(['raise', 'clear']);
export type AlarmKind = z.infer<typeof AlarmKindSchema>;

// ---------------------------------------------------------------- CRC

/** CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection, no xor-out. */
export function crc16CcittFalse(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

// ---------------------------------------------------------------- frames

export interface Frame {
  version: number;
  type: number;
  seq: number;
  payload: Uint8Array;
}

export type FrameRejectReason =
  'too_short' | 'no_sof' | 'bad_version' | 'oversized' | 'length_mismatch' | 'bad_crc';

export type DecodeFrameResult =
  { ok: true; frame: Frame } | { ok: false; reason: FrameRejectReason };

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function encodeFrame(type: number, seq: number, payload: Uint8Array): Uint8Array {
  if (payload.length > MAX_PAYLOAD) {
    throw new RangeError(`payload ${payload.length} exceeds MAX_PAYLOAD ${MAX_PAYLOAD}`);
  }
  const out = new Uint8Array(OVERHEAD + payload.length);
  const view = viewOf(out);
  out[0] = SOF;
  out[1] = VER;
  out[2] = type & 0xff;
  out[3] = seq & 0xff;
  view.setUint16(4, payload.length, true);
  out.set(payload, HEADER_SIZE);
  view.setUint16(
    HEADER_SIZE + payload.length,
    crc16CcittFalse(out.subarray(1, HEADER_SIZE + payload.length)),
    true,
  );
  return out;
}

/** Header-only checks shared by the one-shot and streaming decoders (bytes available so far). */
function headerReject(bytes: Uint8Array): FrameRejectReason | null {
  if (bytes.length >= 1 && bytes[0] !== SOF) return 'no_sof';
  if (bytes.length >= 2 && bytes[1] !== VER) return 'bad_version';
  if (bytes.length >= HEADER_SIZE && viewOf(bytes).getUint16(4, true) > MAX_PAYLOAD) {
    return 'oversized';
  }
  return null;
}

/** Decode exactly one complete frame (MQTT delivers whole frames). */
export function decodeFrame(bytes: Uint8Array): DecodeFrameResult {
  const early = headerReject(bytes);
  if (early) return { ok: false, reason: early };
  if (bytes.length < OVERHEAD) return { ok: false, reason: 'too_short' };
  const view = viewOf(bytes);
  const len = view.getUint16(4, true);
  if (bytes.length !== OVERHEAD + len) return { ok: false, reason: 'length_mismatch' };
  const crc = view.getUint16(HEADER_SIZE + len, true);
  if (crc !== crc16CcittFalse(bytes.subarray(1, HEADER_SIZE + len))) {
    return { ok: false, reason: 'bad_crc' };
  }
  return {
    ok: true,
    frame: {
      version: bytes[1]!,
      type: bytes[2]!,
      seq: bytes[3]!,
      payload: bytes.slice(HEADER_SIZE, HEADER_SIZE + len),
    },
  };
}

export type ParserRejectReason = 'bad_version' | 'oversized' | 'bad_crc';

export interface ParserCounters {
  delivered: number;
  discardedBytes: number;
  rejected: Record<ParserRejectReason, number>;
}

/**
 * Streaming parser for UART-like transports. Discards bytes until SOF, rejects a wrong VER or
 * LEN > MAX_PAYLOAD early, checks the CRC when the frame is complete, and after any rejection
 * drops only that SOF byte and rescans, so a corrupted frame never swallows the good ones.
 */
export class FrameParser {
  private buf: Uint8Array = new Uint8Array(0);
  readonly counters: ParserCounters = {
    delivered: 0,
    discardedBytes: 0,
    rejected: { bad_version: 0, oversized: 0, bad_crc: 0 },
  };

  push(bytes: Uint8Array): Frame[] {
    const merged = new Uint8Array(this.buf.length + bytes.length);
    merged.set(this.buf, 0);
    merged.set(bytes, this.buf.length);
    this.buf = merged;

    const frames: Frame[] = [];
    for (;;) {
      let skip = 0;
      while (skip < this.buf.length && this.buf[skip] !== SOF) skip++;
      this.drop(skip);
      if (this.buf.length === 0) break;

      const early = headerReject(this.buf);
      if (early === 'bad_version' || early === 'oversized') {
        this.counters.rejected[early]++;
        this.drop(1);
        continue;
      }
      if (this.buf.length < HEADER_SIZE) break;
      const total = OVERHEAD + viewOf(this.buf).getUint16(4, true);
      if (this.buf.length < total) break;

      const result = decodeFrame(this.buf.subarray(0, total));
      if (result.ok) {
        frames.push(result.frame);
        this.counters.delivered++;
        this.buf = this.buf.slice(total);
      } else {
        this.counters.rejected.bad_crc++;
        this.drop(1);
      }
    }
    return frames;
  }

  private drop(n: number): void {
    if (n === 0) return;
    this.counters.discardedBytes += n;
    this.buf = this.buf.slice(n);
  }
}

// ---------------------------------------------------------------- messages

const probeCount = z.number().int().min(1).max(4);
const u32 = z.number().int().min(0).max(0xffffffff);

export const HelloSchema = z.object({
  type: z.literal('hello'),
  fwMajor: z.number().int().min(0).max(255),
  fwMinor: z.number().int().min(0).max(255),
  fwPatch: z.number().int().min(0).max(255),
  probeCount,
  bootId: u32.min(1),
  configVersion: u32,
});
export type Hello = z.infer<typeof HelloSchema>;

export const TelemetrySchema = z.object({
  type: z.literal('telemetry'),
  counter: u32,
  uptimeS: u32,
  /** Unix seconds; 0 = device clock not synced. */
  epochS: u32,
  probeCount,
  door: z.enum(['closed', 'open']).nullable(),
  power: z.enum(['mains', 'battery']),
  activeAlarms: z.array(AlarmNameSchema),
  /** 0 = no battery. */
  batteryMv: z.number().int().min(0).max(0xffff),
  /** Four slots in degrees Celsius; null = no reading. */
  temperaturesC: z.array(z.number().nullable()).length(PROBE_SLOTS),
  /** The same readings in centi-degrees as sent; -32768 = no reading. */
  temperaturesCenti: z.array(z.number().int().min(-32768).max(32767)).length(PROBE_SLOTS),
});
export type Telemetry = z.infer<typeof TelemetrySchema>;

export const AlarmEventSchema = z.object({
  type: z.literal('alarm_event'),
  bootId: u32.min(1),
  eventId: u32,
  epochS: u32,
  uptimeS: u32,
  code: AlarmNameSchema,
  channel: z.number().int().min(0).max(3),
  kind: AlarmKindSchema,
  /** Degrees Celsius for temperature codes, minutes for DOOR_OPEN, null otherwise. */
  value: z.number().nullable(),
  /** Same units as `value`. */
  threshold: z.number().nullable(),
});
export type AlarmEvent = z.infer<typeof AlarmEventSchema>;

export const AckSchema = z.object({
  type: z.literal('ack'),
  bootId: u32,
  eventId: u32,
});
export type Ack = z.infer<typeof AckSchema>;

export const DeviceMessageSchema = z.discriminatedUnion('type', [
  HelloSchema,
  TelemetrySchema,
  AlarmEventSchema,
]);
export type DeviceMessage = z.infer<typeof DeviceMessageSchema>;

export type DecodeMessageResult =
  | { ok: true; message: DeviceMessage }
  | { ok: false; reason: 'bad_length' | 'unknown_type' | 'invalid' };

/** Decode a CRC-valid frame into a validated device message. */
export function decodeMessage(frame: Frame): DecodeMessageResult {
  const { type, payload } = frame;
  const expected = (PAYLOAD_LENGTH as Record<number, number | undefined>)[type];
  // ANOMALY_EVENT is reserved (no layout yet). A known type with the wrong LEN is bad_length,
  // as in the C++ codec; a well-formed ACK is server -> device, not a device message.
  if (expected === undefined) return { ok: false, reason: 'unknown_type' };
  if (payload.length !== expected) return { ok: false, reason: 'bad_length' };
  if (type === MSG_ACK) return { ok: false, reason: 'unknown_type' };
  const v = viewOf(payload);

  let candidate: unknown;
  if (type === MSG_HELLO) {
    candidate = {
      type: 'hello',
      fwMajor: v.getUint8(0),
      fwMinor: v.getUint8(1),
      fwPatch: v.getUint8(2),
      probeCount: v.getUint8(3),
      bootId: v.getUint32(4, true),
      configVersion: v.getUint32(8, true),
    };
  } else if (type === MSG_TELEMETRY) {
    const doorByte = v.getUint8(13);
    const powerByte = v.getUint8(14);
    const mask = v.getUint8(15);
    const activeAlarms = ALARM_NAMES.filter((_, i) => mask & (1 << i));
    const centi: number[] = [];
    for (let i = 0; i < PROBE_SLOTS; i++) centi.push(v.getInt16(18 + 2 * i, true));
    candidate = {
      type: 'telemetry',
      counter: v.getUint32(0, true),
      uptimeS: v.getUint32(4, true),
      epochS: v.getUint32(8, true),
      probeCount: v.getUint8(12),
      door:
        doorByte === 0 ? 'closed' : doorByte === 1 ? 'open' : doorByte === 0xff ? null : 'invalid',
      power: powerByte === 0 ? 'mains' : powerByte === 1 ? 'battery' : 'invalid',
      // Bits above the known codes make the message invalid.
      activeAlarms: mask >> ALARM_NAMES.length ? ['invalid'] : activeAlarms,
      batteryMv: v.getUint16(16, true),
      temperaturesC: centi.map((c) => (c === NO_READING ? null : c / 100)),
      temperaturesCenti: centi,
    };
  } else {
    const kindByte = v.getUint8(18);
    const name = ALARM_NAMES[v.getUint8(16) - 1];
    const rawValue = v.getInt16(20, true);
    const rawThreshold = v.getInt16(22, true);
    let value: number | null = null;
    let threshold: number | null = null;
    if (name === 'TEMP_HIGH' || name === 'TEMP_LOW') {
      value = rawValue / 100;
      threshold = rawThreshold / 100;
    } else if (name === 'DOOR_OPEN') {
      value = rawValue;
      threshold = rawThreshold;
    }
    candidate = {
      type: 'alarm_event',
      bootId: v.getUint32(0, true),
      eventId: v.getUint32(4, true),
      epochS: v.getUint32(8, true),
      uptimeS: v.getUint32(12, true),
      code: name ?? 'invalid',
      channel: v.getUint8(17),
      kind: kindByte === KIND_RAISE ? 'raise' : kindByte === KIND_CLEAR ? 'clear' : 'invalid',
      value,
      threshold,
    };
  }

  const parsed = DeviceMessageSchema.safeParse(candidate);
  return parsed.success ? { ok: true, message: parsed.data } : { ok: false, reason: 'invalid' };
}

/** Server -> device acknowledgement of one alarm event. */
export function encodeAck(ack: { bootId: number; eventId: number }, seq: number): Uint8Array {
  const payload = new Uint8Array(PAYLOAD_LENGTH[MSG_ACK]);
  const v = viewOf(payload);
  v.setUint32(0, ack.bootId >>> 0, true);
  v.setUint32(4, ack.eventId >>> 0, true);
  return encodeFrame(MSG_ACK, seq, payload);
}

// ---------------------------------------------------------------- formatting

const hex8 = (n: number) => n.toString(16).toUpperCase().padStart(8, '0');

/** One human-readable log line for a CRC-valid frame. */
export function formatFrame(frame: Frame): string {
  const name =
    MESSAGE_TYPE_NAMES[frame.type] ?? `0x${frame.type.toString(16).toUpperCase().padStart(2, '0')}`;
  const head = `${name} seq=${frame.seq}`;
  if (frame.type === MSG_ACK) {
    if (frame.payload.length !== PAYLOAD_LENGTH[MSG_ACK]) return `${head} bad_length`;
    const v = viewOf(frame.payload);
    return `${head} boot=${hex8(v.getUint32(0, true))} id=${v.getUint32(4, true)}`;
  }
  const decoded = decodeMessage(frame);
  if (!decoded.ok) return `${head} ${decoded.reason}`;
  const m = decoded.message;
  const celsius = (n: number | null) => (n === null ? '-' : `${n.toFixed(2)}C`);
  const minutes = (n: number | null) => (n === null ? '-' : `${n}min`);
  switch (m.type) {
    case 'hello':
      return `${head} fw=${m.fwMajor}.${m.fwMinor}.${m.fwPatch} probes=${m.probeCount} boot=${hex8(m.bootId)} config=${m.configVersion}`;
    case 'telemetry':
      return (
        `${head} counter=${m.counter} uptime=${m.uptimeS}s epoch=${m.epochS} probes=${m.probeCount} ` +
        `door=${m.door ?? 'none'} power=${m.power} battery=${m.batteryMv}mV ` +
        `temps=[${m.temperaturesC.map(celsius).join(',')}] alarms=[${m.activeAlarms.join(',')}]`
      );
    case 'alarm_event': {
      const unit = m.code === 'DOOR_OPEN' ? minutes : celsius;
      const values =
        m.value === null && m.threshold === null
          ? ''
          : ` value=${unit(m.value)} threshold=${unit(m.threshold)}`;
      return `${head} boot=${hex8(m.bootId)} id=${m.eventId} ${m.code} ch=${m.channel} ${m.kind}${values}`;
    }
  }
}

// ---------------------------------------------------------------- MQTT topics

export const DeviceIdSchema = z.string().regex(/^[a-z0-9-]{3,32}$/);

export interface DeviceTopics {
  up: string;
  down: string;
  status: string;
}

export function deviceTopics(deviceId: string): DeviceTopics {
  const id = DeviceIdSchema.parse(deviceId);
  const base = `sentinela/v1/d/${id}`;
  return { up: `${base}/up`, down: `${base}/down`, status: `${base}/status` };
}

export type DeviceTopicChannel = 'up' | 'down' | 'status';

/** Parse a device topic; null when it is not one of the three device topics. */
export function parseDeviceTopic(
  topic: string,
): { deviceId: string; channel: DeviceTopicChannel } | null {
  const m = /^sentinela\/v1\/d\/([a-z0-9-]{3,32})\/(up|down|status)$/.exec(topic);
  return m ? { deviceId: m[1]!, channel: m[2] as DeviceTopicChannel } : null;
}
