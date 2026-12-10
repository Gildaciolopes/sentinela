import {
  ALARM_NAMES,
  PAYLOAD_LENGTH,
  MSG_ALARM_EVENT,
  MSG_ANOMALY_EVENT,
  MSG_CONFIG_RESULT,
  MSG_HELLO,
  MSG_TELEMETRY,
  decodeFrame,
  decodeMessage,
  encodeAck,
  type AlarmEvent,
  type AnomalyEvent,
  type Hello,
  type Telemetry,
} from '@sentinela/schemas';
import type {
  AlarmEventData,
  IngestDevice,
  IngestStore,
  RecordResult,
  TelemetryData,
  TelemetryResult,
} from './types.js';

export interface IngestCounters {
  frames: number;
  stored: number;
  duplicates: number;
  unknown_device: number;
  bad_frame: number;
  ignored: number;
  acks: number;
  errors: number;
  dropped_overflow: number;
  /** Telemetry replayed with a counter below the latest stored one: likely a reboot, lost HELLO. */
  telemetry_duplicate_counter: number;
}

export const emptyCounters = (): IngestCounters => ({
  frames: 0,
  stored: 0,
  duplicates: 0,
  unknown_device: 0,
  bad_frame: 0,
  ignored: 0,
  acks: 0,
  errors: 0,
  dropped_overflow: 0,
  telemetry_duplicate_counter: 0,
});

/** What the handler tells the configuration sender; see ConfigSender. */
export interface ConfigHooks {
  /** A device said HELLO; resend the desired configuration if the device runs another version. */
  onHello(device: IngestDevice, reportedVersion: number): Promise<void>;
  /** A STALE answer made the server raise the desired version; send it now. */
  onRebased(device: IngestDevice): Promise<void>;
}

/** Sends one server frame to a device's `down` topic (QoS 1). */
export type AckPublisher = (deviceId: string, frame: Uint8Array) => Promise<void>;

export interface IngestLogger {
  warn(message: string): void;
}

const u32At = (payload: Uint8Array, offset: number): number =>
  new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(offset, true);

/**
 * A CRC-valid 24-byte ALARM_EVENT that `decodeMessage` rejected (a code or kind from newer
 * firmware, a channel out of range, any other schema failure). The ids at the start of the payload
 * are still trustworthy, so it is acknowledged and kept raw for inspection (protocol rule 7), but
 * it is never interpreted: code and kind stay UNKNOWN, so it cannot open or close an alarm.
 */
export function rawAlarmEvent(payload: Uint8Array): AlarmEventData {
  const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const epoch = v.getUint32(8, true);
  return {
    bootId: BigInt(v.getUint32(0, true)),
    eventId: BigInt(v.getUint32(4, true)),
    code: 'UNKNOWN',
    channel: v.getUint8(17),
    kind: 'UNKNOWN',
    value: null,
    threshold: null,
    deviceTime: epoch > 0 ? new Date(epoch * 1000) : null,
    raw: payload.slice(),
  };
}

/** Same rule as rawAlarmEvent for a CRC-valid 24-byte ANOMALY_EVENT that did not decode. */
export function rawAnomalyEvent(payload: Uint8Array): AlarmEventData {
  const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const epoch = v.getUint32(8, true);
  return {
    bootId: BigInt(v.getUint32(0, true)),
    eventId: BigInt(v.getUint32(4, true)),
    code: 'UNKNOWN',
    channel: v.getUint8(16),
    kind: 'UNKNOWN',
    value: null,
    threshold: null,
    deviceTime: epoch > 0 ? new Date(epoch * 1000) : null,
    raw: payload.slice(),
  };
}

/** Anomaly events are stored as ANOMALY alarm events: channel 0 sound, 1 vibration, value = score. */
function anomalyEventData(m: AnomalyEvent): AlarmEventData {
  return {
    bootId: BigInt(m.bootId),
    eventId: BigInt(m.eventId),
    code: 'ANOMALY',
    channel: m.channel === 'sound' ? 0 : 1,
    kind: m.kind === 'raise' ? 'RAISE' : 'CLEAR',
    value: m.score,
    threshold: m.threshold,
    deviceTime: m.epochS > 0 ? new Date(m.epochS * 1000) : null,
  };
}

function alarmEventData(m: AlarmEvent): AlarmEventData {
  return {
    bootId: BigInt(m.bootId),
    eventId: BigInt(m.eventId),
    code: m.code,
    channel: m.channel,
    kind: m.kind === 'raise' ? 'RAISE' : 'CLEAR',
    value: m.value,
    threshold: m.threshold,
    deviceTime: m.epochS > 0 ? new Date(m.epochS * 1000) : null,
  };
}

function telemetryData(m: Telemetry): TelemetryData {
  const mask = m.activeAlarms.reduce((acc, name) => acc | (1 << ALARM_NAMES.indexOf(name)), 0);
  return {
    counter: BigInt(m.counter),
    deviceTime: m.epochS > 0 ? new Date(m.epochS * 1000) : null,
    temps: m.temperaturesCenti,
    door: m.door === null ? null : m.door === 'open' ? 'OPEN' : 'CLOSED',
    power: m.power === 'battery' ? 'BATTERY' : 'MAINS',
    batteryMv: m.batteryMv,
    activeAlarms: mask,
  };
}

const fwVersion = (m: Hello): string => `${m.fwMajor}.${m.fwMinor}.${m.fwPatch}`;

/**
 * Handles frames from `sentinela/v1/d/<id>/up` and presence from `.../status`. Messages must be
 * fed one at a time (the MQTT layer serializes them) so events of one device apply in arrival
 * order. Rules that matter:
 * - an alarm or anomaly event is acknowledged whether the device is unknown, the event is a duplicate or the
 *   code is unreadable (protocol rule 7), so the device outbox always drains;
 * - for a claimed device the ACK follows a successful write: if the database is down nothing is
 *   acknowledged and the device resends, so no alarm event is lost to an outage;
 * - this class never decides alarm correctness from the network or an AI, only stores what the
 *   device decided.
 */
export class IngestHandler {
  readonly counters: IngestCounters = emptyCounters();
  private ackSeq = 0;

  constructor(
    private readonly store: IngestStore,
    private readonly publishAck: AckPublisher,
    private readonly log: IngestLogger = { warn: () => undefined },
    private readonly config?: ConfigHooks,
  ) {}

  /** Returns and zeroes the counters (for the periodic metrics line). */
  drainCounters(): IngestCounters {
    const snapshot = { ...this.counters };
    Object.assign(this.counters, emptyCounters());
    return snapshot;
  }

  async handleUp(deviceId: string, bytes: Uint8Array, now: Date = new Date()): Promise<void> {
    this.counters.frames++;
    const decoded = decodeFrame(bytes);
    if (!decoded.ok) {
      this.counters.bad_frame++;
      return;
    }
    const { frame } = decoded;

    if (
      frame.type === MSG_ALARM_EVENT &&
      frame.payload.length === PAYLOAD_LENGTH[MSG_ALARM_EVENT]
    ) {
      await this.handleAlarmEvent(deviceId, frame.payload, now);
      return;
    }
    if (
      frame.type === MSG_ANOMALY_EVENT &&
      frame.payload.length === PAYLOAD_LENGTH[MSG_ANOMALY_EVENT]
    ) {
      await this.handleAlarmEvent(deviceId, frame.payload, now, MSG_ANOMALY_EVENT);
      return;
    }
    if (
      frame.type !== MSG_HELLO &&
      frame.type !== MSG_TELEMETRY &&
      frame.type !== MSG_CONFIG_RESULT
    ) {
      this.counters.ignored++; // reserved or server-direction types, unknown types
      return;
    }
    const message = decodeMessage(frame);
    if (!message.ok) {
      this.counters.bad_frame++;
      return;
    }
    const device = await this.store.findDevice(deviceId);
    if (!device) {
      this.counters.unknown_device++;
      return;
    }
    const m = message.message;
    if (m.type === 'hello') {
      await this.store.recordHello(
        device,
        { fwVersion: fwVersion(m), bootId: BigInt(m.bootId), configVersion: m.configVersion },
        now,
      );
      this.counters.stored++;
      await this.afterHello(device, m.configVersion);
    } else if (m.type === 'config_result') {
      const rebased = await this.store.recordConfigResult(device, m.configVersion, m.result, now);
      this.counters.stored++;
      if (rebased) await this.afterRebase(device);
    } else if (m.type === 'telemetry') {
      const result = await this.store.recordTelemetry(device, telemetryData(m), now);
      if (result === 'duplicate-lower-counter') {
        // Same (boot, counter) already stored while a higher counter exists: most likely the
        // device rebooted and its HELLO was lost, so the old boot id is still on file.
        this.counters.telemetry_duplicate_counter++;
        this.log.warn(`telemetry counter ${m.counter} of ${deviceId} repeats a stored one`);
      }
      this.count(result);
    }
  }

  /** The HELLO is stored; a failure to queue the configuration send must not undo that. */
  private async afterHello(device: IngestDevice, reportedVersion: number): Promise<void> {
    if (!this.config) return;
    try {
      await this.config.onHello(device, reportedVersion);
    } catch (error) {
      this.counters.errors++;
      this.log.warn(
        `config check after HELLO of ${device.deviceId} failed: ${error instanceof Error ? error.message : 'error'}`,
      );
    }
  }

  private async afterRebase(device: IngestDevice): Promise<void> {
    if (!this.config) return;
    try {
      await this.config.onRebased(device);
    } catch (error) {
      // The 30 s sweep sends the rebased version anyway.
      this.counters.errors++;
      this.log.warn(
        `config resend after a stale answer of ${device.deviceId} failed: ${error instanceof Error ? error.message : 'error'}`,
      );
    }
  }

  async handleStatus(deviceId: string, payload: Uint8Array): Promise<void> {
    const text = Buffer.from(payload).toString('utf8').trim();
    if (text !== 'online' && text !== 'offline') {
      this.counters.ignored++;
      return;
    }
    const device = await this.store.findDevice(deviceId);
    if (!device) {
      this.counters.unknown_device++;
      return;
    }
    await this.store.setOnline(device, text === 'online');
  }

  /** ALARM_EVENT and ANOMALY_EVENT share the outbox, the ACK rule and the ordering rules. */
  private async handleAlarmEvent(
    deviceId: string,
    payload: Uint8Array,
    now: Date,
    type: typeof MSG_ALARM_EVENT | typeof MSG_ANOMALY_EVENT = MSG_ALARM_EVENT,
  ): Promise<void> {
    const bootId = u32At(payload, 0);
    const eventId = u32At(payload, 4);
    const decoded = decodeMessage({ version: 1, type, seq: 0, payload });
    let event: AlarmEventData;
    if (decoded.ok && decoded.message.type === 'alarm_event') {
      event = alarmEventData(decoded.message);
    } else if (decoded.ok && decoded.message.type === 'anomaly_event') {
      event = anomalyEventData(decoded.message);
    } else {
      event = type === MSG_ANOMALY_EVENT ? rawAnomalyEvent(payload) : rawAlarmEvent(payload);
    }

    const device = await this.store.findDevice(deviceId);
    if (!device) {
      this.counters.unknown_device++;
    } else if (bootId === 0) {
      // Boot 0 is reserved for server-generated events; a device never uses it.
      this.counters.bad_frame++;
    } else {
      this.count(await this.store.recordAlarmEvent(device, event, now));
    }
    await this.ack(deviceId, bootId, eventId);
  }

  private count(result: RecordResult | TelemetryResult): void {
    if (result === 'stored') this.counters.stored++;
    else this.counters.duplicates++;
  }

  private async ack(deviceId: string, bootId: number, eventId: number): Promise<void> {
    this.ackSeq = (this.ackSeq + 1) & 0xff;
    try {
      await this.publishAck(deviceId, encodeAck({ bootId, eventId }, this.ackSeq));
      this.counters.acks++;
    } catch (error) {
      // The device resends an unacknowledged event, so a failed ACK costs a retry, not data.
      this.counters.errors++;
      this.log.warn(
        `ack failed for ${deviceId}: ${error instanceof Error ? error.message : 'error'}`,
      );
    }
  }
}
