import {
  MSG_ALARM_EVENT,
  MSG_ANOMALY_EVENT,
  MSG_CONFIG_RESULT,
  MSG_HELLO,
  MSG_TELEMETRY,
  encodeFrame,
} from '@sentinela/schemas';
import type { ConfigResult } from '@sentinela/schemas';
import type {
  AlarmEventData,
  HelloData,
  IngestDevice,
  IngestStore,
  RecordResult,
  TelemetryData,
  TelemetryResult,
} from '../src/ingest/types.js';

export const DEVICE: IngestDevice = {
  id: 'dev-row-1',
  tenantId: 'tenant-a',
  siteId: 'site-1',
  deviceId: 'sim-door-01',
  bootId: null,
};

export function alarmFrame(o: {
  bootId?: number;
  eventId: number;
  code?: number;
  channel?: number;
  kind?: number;
  value?: number;
  threshold?: number;
  epochS?: number;
}): Uint8Array {
  const payload = new Uint8Array(24);
  const v = new DataView(payload.buffer);
  v.setUint32(0, o.bootId ?? 0xdeadbeef, true);
  v.setUint32(4, o.eventId, true);
  v.setUint32(8, o.epochS ?? 0, true);
  v.setUint32(12, 100, true);
  v.setUint8(16, o.code ?? 4);
  v.setUint8(17, o.channel ?? 0);
  v.setUint8(18, o.kind ?? 1);
  v.setInt16(20, o.value ?? 0, true);
  v.setInt16(22, o.threshold ?? 0, true);
  return encodeFrame(MSG_ALARM_EVENT, 7, payload);
}

export function anomalyFrame(o: {
  bootId?: number;
  eventId: number;
  channel?: number;
  kind?: number;
  scoreX100?: number;
  thresholdX100?: number;
  topBand?: number;
  epochS?: number;
  length?: number;
}): Uint8Array {
  const payload = new Uint8Array(o.length ?? 24);
  const v = new DataView(payload.buffer);
  v.setUint32(0, o.bootId ?? 0xdeadbeef, true);
  v.setUint32(4, o.eventId, true);
  v.setUint32(8, o.epochS ?? 0, true);
  v.setUint32(12, 100, true);
  v.setUint8(16, o.channel ?? 0);
  v.setUint8(17, o.kind ?? 1);
  v.setUint16(18, o.scoreX100 ?? 742, true);
  v.setUint16(20, o.thresholdX100 ?? 400, true);
  v.setUint8(22, o.topBand ?? 11);
  return encodeFrame(MSG_ANOMALY_EVENT, 8, payload);
}

export function helloFrame(bootId = 0x11223344, configVersion = 0): Uint8Array {
  const payload = new Uint8Array(12);
  const v = new DataView(payload.buffer);
  payload.set([1, 2, 3, 2]); // fw 1.2.3, two probes
  v.setUint32(4, bootId, true);
  v.setUint32(8, configVersion, true);
  return encodeFrame(MSG_HELLO, 1, payload);
}

export function telemetryFrame(counter = 1, epochS = 0): Uint8Array {
  const payload = new Uint8Array(26);
  const v = new DataView(payload.buffer);
  v.setUint32(0, counter, true);
  v.setUint32(4, 60, true);
  v.setUint32(8, epochS, true);
  payload[12] = 2; // probes
  payload[13] = 1; // door open
  payload[14] = 0; // mains
  payload[15] = 0b1000; // DOOR_OPEN active
  v.setUint16(16, 0, true);
  v.setInt16(18, 450, true);
  v.setInt16(20, -32768, true);
  v.setInt16(22, -32768, true);
  v.setInt16(24, -32768, true);
  return encodeFrame(MSG_TELEMETRY, 2, payload);
}

export class FakeStore implements IngestStore {
  device: IngestDevice | null = DEVICE;
  failWrites = false;
  alarmResult: RecordResult = 'stored';
  telemetryResult: TelemetryResult = 'stored';
  calls: string[] = [];
  hellos: HelloData[] = [];
  telemetry: TelemetryData[] = [];
  events: AlarmEventData[] = [];
  online: boolean[] = [];
  silent: IngestDevice[] = [];
  opened: IngestDevice[] = [];
  cutoffs: Date[] = [];

  findDevice(deviceId: string): Promise<IngestDevice | null> {
    this.calls.push(`find:${deviceId}`);
    return Promise.resolve(this.device);
  }
  recordHello(_d: IngestDevice, hello: HelloData): Promise<void> {
    this.calls.push('hello');
    this.hellos.push(hello);
    return Promise.resolve();
  }
  recordTelemetry(_d: IngestDevice, data: TelemetryData): Promise<TelemetryResult> {
    this.calls.push('telemetry');
    this.telemetry.push(data);
    return Promise.resolve(this.telemetryResult);
  }
  recordAlarmEvent(_d: IngestDevice, event: AlarmEventData, _now?: Date): Promise<RecordResult> {
    this.calls.push('event');
    if (this.failWrites) return Promise.reject(new Error('database down'));
    this.events.push(event);
    return Promise.resolve(this.alarmResult);
  }
  configResults: { version: number; result: ConfigResult }[] = [];
  rebased = false;
  recordConfigResult(_d: IngestDevice, version: number, result: ConfigResult): Promise<boolean> {
    this.calls.push('config_result');
    this.configResults.push({ version, result });
    return Promise.resolve(this.rebased && result === 'stale');
  }
  setOnline(_d: IngestDevice, online: boolean): Promise<void> {
    this.calls.push('online');
    this.online.push(online);
    return Promise.resolve();
  }
  findSilent(cutoff: Date): Promise<IngestDevice[]> {
    this.cutoffs.push(cutoff);
    return Promise.resolve(this.silent);
  }
  openSilent(device: IngestDevice): Promise<'opened' | 'skipped'> {
    this.opened.push(device);
    return Promise.resolve('opened');
  }
}

export function configResultFrame(version: number, result: number): Uint8Array {
  const payload = new Uint8Array(8);
  const v = new DataView(payload.buffer);
  v.setUint32(0, version, true);
  v.setUint8(4, result);
  return encodeFrame(MSG_CONFIG_RESULT, 3, payload);
}
