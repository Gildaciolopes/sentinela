import { encodeConfig } from '@sentinela/schemas';
import type { ConfigJobs } from '../devices/config-jobs.js';
import {
  CONFIG_RESEND_AFTER_MS,
  readValues,
  shouldSendConfig,
  type ConfigRow,
} from '../devices/config-logic.js';
import type { AckPublisher, ConfigHooks, IngestLogger } from './ingest-handler.js';
import type { IngestDevice } from './types.js';

/** The desired configuration of a device, as the sender needs it. */
export interface DesiredConfig extends Pick<
  ConfigRow,
  'version' | 'values' | 'appliedVersion' | 'lastResult' | 'lastResultVersion' | 'lastSentAt'
> {
  probeCount: number;
  online: boolean;
}

/** Storage the sender needs; the Prisma implementation scopes everything to the device's tenant. */
export interface ConfigSendStore {
  findDevice(deviceId: string): Promise<IngestDevice | null>;
  /** null: the device has no configuration row. */
  loadDesired(device: IngestDevice): Promise<DesiredConfig | null>;
  markSent(device: IngestDevice, version: number, at: Date): Promise<void>;
  /** Online devices still owing an answer for their desired version, last sent before `cutoff`. */
  findDue(cutoff: Date, limit: number): Promise<IngestDevice[]>;
}

/** Most devices handled per sweep; a backlog is worked off over the next sweeps. */
const BATCH = 200;

/**
 * Sends the desired configuration to devices (docs/protocol.md, CONFIG). Alarms never depend on
 * this: a device keeps the configuration it has until a valid one arrives.
 * - `trigger` (job after a change or a HELLO mismatch): send now, if the device is online;
 * - `sweep` (every 30 s): resend to online devices that have not answered for their version
 *   and were last sent to more than 30 s ago;
 * - `onHello`: a device that reports another version than the desired one gets a send queued.
 */
export class ConfigSender implements ConfigHooks {
  private seq = 0;

  constructor(
    private readonly store: ConfigSendStore,
    private readonly publish: AckPublisher,
    private readonly jobs: ConfigJobs,
    private readonly log: IngestLogger = { warn: () => undefined },
  ) {}

  async onHello(device: IngestDevice, reportedVersion: number): Promise<void> {
    const desired = await this.store.loadDesired(device);
    if (!desired || desired.version <= 0 || desired.version === reportedVersion) return;
    // The device already refused this very version: sending it again would only repeat that.
    if (desired.lastResult === 'REJECTED' && desired.lastResultVersion === desired.version) return;
    await this.jobs.enqueue(device.deviceId);
  }

  /** Returns true when a CONFIG was published. */
  async trigger(deviceId: string, now: Date = new Date()): Promise<boolean> {
    const device = await this.store.findDevice(deviceId);
    if (!device) return false;
    const desired = await this.store.loadDesired(device);
    if (!desired || !desired.online || desired.version <= 0) return false;
    return this.send(device, desired, now);
  }

  /** Returns how many CONFIG frames were published. */
  async sweep(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - CONFIG_RESEND_AFTER_MS);
    let sent = 0;
    for (const device of await this.store.findDue(cutoff, BATCH)) {
      try {
        const desired = await this.store.loadDesired(device);
        if (!desired || !shouldSendConfig(desired, desired.online, now)) continue;
        if (await this.send(device, desired, now)) sent++;
      } catch (error) {
        // One failing device must not stop the sweep for the others.
        this.log.warn(
          `config resend failed for ${device.deviceId}: ${error instanceof Error ? error.message : 'error'}`,
        );
      }
    }
    return sent;
  }

  private async send(device: IngestDevice, desired: DesiredConfig, now: Date): Promise<boolean> {
    this.seq = (this.seq + 1) & 0xff;
    const config = readValues(desired.values, desired.probeCount);
    const frame = encodeConfig({ ...config, configVersion: desired.version }, this.seq);
    await this.publish(device.deviceId, frame);
    await this.store.markSent(device, desired.version, now);
    return true;
  }
}
