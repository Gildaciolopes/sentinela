import type { AlarmName, ConfigResult } from '@sentinela/schemas';

/** A claimed device as ingestion needs it: enough to scope every write to its tenant and site. */
export interface IngestDevice {
  id: string;
  tenantId: string;
  siteId: string;
  deviceId: string;
  /** From its last HELLO; telemetry carries no boot id, so readings use this one (0 if unknown). */
  bootId: bigint | null;
}

export interface HelloData {
  fwVersion: string;
  bootId: bigint;
  /** The configuration version the device runs (0 = factory defaults). */
  configVersion: number;
}

export interface TelemetryData {
  counter: bigint;
  deviceTime: Date | null;
  /** Four slots in centi-degrees; -32768 = no reading. */
  temps: number[];
  door: 'CLOSED' | 'OPEN' | null;
  power: 'MAINS' | 'BATTERY';
  batteryMv: number;
  activeAlarms: number;
}

export interface AlarmEventData {
  bootId: bigint;
  eventId: bigint;
  code: AlarmName | 'ANOMALY' | 'UNKNOWN';
  channel: number;
  kind: 'RAISE' | 'CLEAR' | 'UNKNOWN';
  value: number | null;
  threshold: number | null;
  deviceTime: Date | null;
  /** Payload of an event this server could not interpret. */
  raw?: Uint8Array;
}

export type RecordResult = 'stored' | 'duplicate';
/** A duplicate telemetry whose counter is below the latest stored one is reported separately. */
export type TelemetryResult = RecordResult | 'duplicate-lower-counter';

/**
 * Everything the ingestion handler needs from storage. The Prisma implementation scopes every
 * write to the device's tenant; tests use an in-memory fake.
 */
export interface IngestStore {
  /** Lookup by the id in the MQTT topic (not tenant-scoped until mapped). null: not claimed. */
  findDevice(deviceId: string): Promise<IngestDevice | null>;
  recordHello(device: IngestDevice, hello: HelloData, now: Date): Promise<void>;
  recordTelemetry(device: IngestDevice, data: TelemetryData, now: Date): Promise<TelemetryResult>;
  recordAlarmEvent(device: IngestDevice, event: AlarmEventData, now: Date): Promise<RecordResult>;
  setOnline(device: IngestDevice, online: boolean): Promise<void>;
  /**
   * Stores a device's answer to a CONFIG (see PrismaIngestStore.recordConfigResult). Returns true
   * when a STALE answer made the server raise the desired version (it must be sent again).
   */
  recordConfigResult(
    device: IngestDevice,
    version: number,
    result: ConfigResult,
    now: Date,
  ): Promise<boolean>;
  /** Claimed devices not heard from since `cutoff` that have no open DEVICE_SILENT alarm. */
  findSilent(cutoff: Date, limit: number): Promise<IngestDevice[]>;
  /** Opens DEVICE_SILENT unless the device spoke since `cutoff` or one is already open. */
  openSilent(device: IngestDevice, now: Date, cutoff: Date): Promise<'opened' | 'skipped'>;
}
