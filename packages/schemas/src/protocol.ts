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
export const MSG_CONFIG_RESULT = 0x05;
export const MSG_ACK = 0x80;
export const MSG_CONFIG = 0x81;

export const MESSAGE_TYPE_NAMES: Readonly<Record<number, string>> = {
  [MSG_HELLO]: 'HELLO',
  [MSG_TELEMETRY]: 'TELEMETRY',
  [MSG_ALARM_EVENT]: 'ALARM_EVENT',
  [MSG_ANOMALY_EVENT]: 'ANOMALY_EVENT',
  [MSG_CONFIG_RESULT]: 'CONFIG_RESULT',
  [MSG_ACK]: 'ACK',
  [MSG_CONFIG]: 'CONFIG',
};

export const PAYLOAD_LENGTH = {
  [MSG_HELLO]: 12,
  [MSG_TELEMETRY]: 26,
  [MSG_ALARM_EVENT]: 24,
  [MSG_ANOMALY_EVENT]: 24,
  [MSG_CONFIG_RESULT]: 8,
  [MSG_ACK]: 8,
  [MSG_CONFIG]: 56,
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

export const ANOMALY_CHANNELS = ['sound', 'vibration'] as const;
export const AnomalyChannelSchema = z.enum(ANOMALY_CHANNELS);
export type AnomalyChannel = z.infer<typeof AnomalyChannelSchema>;

export const AnomalyEventSchema = z.object({
  type: z.literal('anomaly_event'),
  bootId: u32.min(1),
  eventId: u32,
  epochS: u32,
  uptimeS: u32,
  channel: AnomalyChannelSchema,
  kind: AlarmKindSchema,
  /** Anomaly score (wire value / 100). */
  score: z.number().min(0).max(655.35),
  /** Threshold in force (wire value / 100). */
  threshold: z.number().min(0).max(655.35),
  /** Index of the feature band that deviated most (0-31); null when the device sent 255. */
  topBand: z.number().int().min(0).max(31).nullable(),
});
export type AnomalyEvent = z.infer<typeof AnomalyEventSchema>;

export const AckSchema = z.object({
  type: z.literal('ack'),
  bootId: u32,
  eventId: u32,
});
export type Ack = z.infer<typeof AckSchema>;

export const CONFIG_RESULT_NAMES = ['applied', 'rejected', 'stale'] as const;
export const ConfigResultSchema = z.enum(CONFIG_RESULT_NAMES);
export type ConfigResult = z.infer<typeof ConfigResultSchema>;

export const ConfigResultMessageSchema = z.object({
  type: z.literal('config_result'),
  configVersion: u32,
  result: ConfigResultSchema,
});
export type ConfigResultMessage = z.infer<typeof ConfigResultMessageSchema>;

export const DeviceMessageSchema = z.discriminatedUnion('type', [
  HelloSchema,
  TelemetrySchema,
  AlarmEventSchema,
  AnomalyEventSchema,
  ConfigResultMessageSchema,
]);
export type DeviceMessage = z.infer<typeof DeviceMessageSchema>;

export type DecodeMessageResult =
  | { ok: true; message: DeviceMessage }
  | { ok: false; reason: 'bad_length' | 'unknown_type' | 'invalid' };

/** Decode a CRC-valid frame into a validated device message. */
export function decodeMessage(frame: Frame): DecodeMessageResult {
  const { type, payload } = frame;
  const expected = (PAYLOAD_LENGTH as Record<number, number | undefined>)[type];
  // A known type with the wrong LEN is bad_length, as in the C++ codec; a well-formed ACK is server -> device, not a device message.
  if (expected === undefined) return { ok: false, reason: 'unknown_type' };
  if (payload.length !== expected) return { ok: false, reason: 'bad_length' };
  if (type === MSG_ACK || type === MSG_CONFIG) return { ok: false, reason: 'unknown_type' };
  const v = viewOf(payload);

  let candidate: unknown;
  if (type === MSG_CONFIG_RESULT) {
    const resultByte = v.getUint8(4);
    candidate = {
      type: 'config_result',
      configVersion: v.getUint32(0, true),
      result: CONFIG_RESULT_NAMES[resultByte] ?? 'invalid',
    };
  } else if (type === MSG_HELLO) {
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
  } else if (type === MSG_ANOMALY_EVENT) {
    const channelByte = v.getUint8(16);
    const kindByte = v.getUint8(17);
    const band = v.getUint8(22);
    candidate = {
      type: 'anomaly_event',
      bootId: v.getUint32(0, true),
      eventId: v.getUint32(4, true),
      epochS: v.getUint32(8, true),
      uptimeS: v.getUint32(12, true),
      channel: ANOMALY_CHANNELS[channelByte] ?? 'invalid',
      kind: kindByte === KIND_RAISE ? 'raise' : kindByte === KIND_CLEAR ? 'clear' : 'invalid',
      score: v.getUint16(18, true) / 100,
      threshold: v.getUint16(20, true) / 100,
      topBand: band === 0xff ? null : band,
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

// ---------------------------------------------------------------- remote configuration

/** Ranges of docs/protocol.md (CONFIG). Temperatures in degrees Celsius, delays in seconds. */
export const CONFIG_LIMITS = {
  tempC: { min: -55, max: 125 },
  hysteresisC: { min: 0.01, max: 20 },
  raiseDelayS: { min: 1, max: 43200 },
  clearDelayS: { min: 1, max: 43200 },
  doorMaxOpenS: { min: 1, max: 7200 },
  powerLossDelayS: { min: 1, max: 3600 },
  faultDelayS: { min: 10, max: 3600 },
  telemetryIntervalS: { min: 5, max: 3600 },
} as const;

/** What a device runs until it is configured (state-machines.md defaults as used by the core). */
export const DEFAULT_PROBE_CONFIG = {
  highC: 8,
  lowC: null,
  hysteresisC: 1,
  raiseDelayS: 900,
  clearDelayS: 60,
} as const;

const probeConfigShape = {
  highC: z.number().finite(),
  /** null = low limit disabled. */
  lowC: z.number().finite().nullable(),
  hysteresisC: z.number().finite(),
  raiseDelayS: z.number().int(),
  clearDelayS: z.number().int(),
};
const deviceConfigShape = {
  /** One entry per probe in use (1 to 4). */
  probes: z.array(z.object(probeConfigShape)).min(1).max(PROBE_SLOTS),
  doorMaxOpenS: z.number().int(),
  powerLossDelayS: z.number().int(),
  faultDelayS: z.number().int(),
  telemetryIntervalS: z.number().int(),
};
/** Plain shape without range checks, to extend; use DeviceConfigSchema to validate. */
export const DeviceConfigBaseSchema = z.object(deviceConfigShape);
export type DeviceConfig = z.infer<typeof DeviceConfigBaseSchema>;
export type ProbeConfig = DeviceConfig['probes'][number];

export interface ConfigIssue {
  /** Dotted path, e.g. `probes.1.highC` or `doorMaxOpenS`. */
  path: string;
  code: 'range' | 'precision' | 'low_vs_high';
  message: string;
}

const centi = (c: number): number => Math.round(c * 100);
const isCenti = (c: number): boolean => Math.abs(c * 100 - Math.round(c * 100)) < 1e-6;

/** Validate a configuration with the protocol's ranges; an empty list means valid. */
export function validateDeviceConfig(config: DeviceConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const range = (
    path: string,
    value: number,
    { min, max }: { min: number; max: number },
    unit: boolean,
  ): boolean => {
    if (!Number.isFinite(value) || value < min || value > max) {
      issues.push({ path, code: 'range', message: `${path} must be between ${min} and ${max}` });
      return false;
    }
    if (unit && !isCenti(value)) {
      issues.push({ path, code: 'precision', message: `${path} allows at most 2 decimals` });
      return false;
    }
    return true;
  };
  config.probes.forEach((p, i) => {
    const at = (f: string) => `probes.${i}.${f}`;
    const highOk = range(at('highC'), p.highC, CONFIG_LIMITS.tempC, true);
    const hystOk = range(at('hysteresisC'), p.hysteresisC, CONFIG_LIMITS.hysteresisC, true);
    range(at('raiseDelayS'), p.raiseDelayS, CONFIG_LIMITS.raiseDelayS, false);
    range(at('clearDelayS'), p.clearDelayS, CONFIG_LIMITS.clearDelayS, false);
    if (p.lowC !== null) {
      const lowOk = range(at('lowC'), p.lowC, CONFIG_LIMITS.tempC, true);
      if (lowOk && highOk && hystOk && centi(p.lowC) >= centi(p.highC) - 2 * centi(p.hysteresisC)) {
        issues.push({
          path: at('lowC'),
          code: 'low_vs_high',
          message: `${at('lowC')} must be below highC minus 2 x hysteresisC`,
        });
      }
    }
  });
  range('doorMaxOpenS', config.doorMaxOpenS, CONFIG_LIMITS.doorMaxOpenS, false);
  range('powerLossDelayS', config.powerLossDelayS, CONFIG_LIMITS.powerLossDelayS, false);
  range('faultDelayS', config.faultDelayS, CONFIG_LIMITS.faultDelayS, false);
  range('telemetryIntervalS', config.telemetryIntervalS, CONFIG_LIMITS.telemetryIntervalS, false);
  return issues;
}

/** The same validation as a zod schema (use for request bodies). */
export const DeviceConfigSchema = DeviceConfigBaseSchema.superRefine((config, ctx) => {
  for (const issue of validateDeviceConfig(config)) {
    ctx.addIssue({
      code: 'custom',
      path: issue.path.split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : s)),
      message: issue.message,
    });
  }
});

/** The configuration a device runs before it is configured: version 0 in HELLO. */
export function defaultDeviceConfig(probeCount: number): DeviceConfig {
  return {
    probes: Array.from({ length: probeCount }, () => ({ ...DEFAULT_PROBE_CONFIG })),
    doorMaxOpenS: 300,
    powerLossDelayS: 30,
    faultDelayS: 120,
    telemetryIntervalS: 60,
  };
}

export const CONFIG_PAYLOAD_PROBE_SIZE = 11;

/** Server -> device configuration. Unused probe blocks are padded with harmless defaults. */
export function encodeConfig(
  config: DeviceConfig & { configVersion: number },
  seq: number,
): Uint8Array {
  const payload = new Uint8Array(PAYLOAD_LENGTH[MSG_CONFIG]);
  const v = viewOf(payload);
  v.setUint32(0, config.configVersion >>> 0, true);
  for (let i = 0; i < PROBE_SLOTS; i++) {
    const p: ProbeConfig = config.probes[i] ?? { ...DEFAULT_PROBE_CONFIG, highC: 8, lowC: null };
    const o = 4 + i * CONFIG_PAYLOAD_PROBE_SIZE;
    v.setUint8(o, p.lowC === null ? 0 : 1);
    v.setInt16(o + 1, centi(p.highC), true);
    v.setInt16(o + 3, p.lowC === null ? 0 : centi(p.lowC), true);
    v.setUint16(o + 5, centi(p.hysteresisC), true);
    v.setUint16(o + 7, p.raiseDelayS, true);
    v.setUint16(o + 9, p.clearDelayS, true);
  }
  v.setUint16(48, config.doorMaxOpenS, true);
  v.setUint16(50, config.powerLossDelayS, true);
  v.setUint16(52, config.faultDelayS, true);
  v.setUint16(54, config.telemetryIntervalS, true);
  return encodeFrame(MSG_CONFIG, seq, payload);
}

export interface DecodedConfig extends DeviceConfig {
  configVersion: number;
}

export type DecodeConfigResult =
  { ok: true; config: DecodedConfig } | { ok: false; reason: 'bad_length' | 'unknown_type' };

/**
 * Decode a CONFIG frame (server -> device; for tests and tools). Always returns the four probe
 * blocks; values are not range-checked, use validateDeviceConfig.
 */
export function decodeConfig(frame: Frame): DecodeConfigResult {
  if (frame.type !== MSG_CONFIG) return { ok: false, reason: 'unknown_type' };
  if (frame.payload.length !== PAYLOAD_LENGTH[MSG_CONFIG])
    return { ok: false, reason: 'bad_length' };
  const v = viewOf(frame.payload);
  const probes: ProbeConfig[] = [];
  for (let i = 0; i < PROBE_SLOTS; i++) {
    const o = 4 + i * CONFIG_PAYLOAD_PROBE_SIZE;
    probes.push({
      highC: v.getInt16(o + 1, true) / 100,
      lowC: v.getUint8(o) & 1 ? v.getInt16(o + 3, true) / 100 : null,
      hysteresisC: v.getUint16(o + 5, true) / 100,
      raiseDelayS: v.getUint16(o + 7, true),
      clearDelayS: v.getUint16(o + 9, true),
    });
  }
  return {
    ok: true,
    config: {
      configVersion: v.getUint32(0, true),
      probes,
      doorMaxOpenS: v.getUint16(48, true),
      powerLossDelayS: v.getUint16(50, true),
      faultDelayS: v.getUint16(52, true),
      telemetryIntervalS: v.getUint16(54, true),
    },
  };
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
  if (frame.type === MSG_CONFIG) {
    const cfg = decodeConfig(frame);
    return cfg.ok ? `${head} version=${cfg.config.configVersion}` : `${head} ${cfg.reason}`;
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
    case 'anomaly_event':
      return (
        `${head} boot=${hex8(m.bootId)} id=${m.eventId} ANOMALY ${m.channel} ${m.kind} ` +
        `score=${m.score.toFixed(2)} threshold=${m.threshold.toFixed(2)} band=${m.topBand ?? '-'}`
      );
    case 'config_result':
      return `${head} version=${m.configVersion} result=${m.result}`;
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
