import type { IngestLogger } from './ingest-handler.js';
import type { IngestStore } from './types.js';

/** Most devices handled per sweep; a backlog is worked off over the next sweeps. */
const BATCH = 500;

/**
 * Silence is an alarm: a claimed device not heard from for `afterS` seconds gets a DEVICE_SILENT
 * alarm, even when the device itself can no longer report. Runs from a BullMQ repeatable job.
 */
export class SilentCheck {
  constructor(
    private readonly store: IngestStore,
    private readonly afterS: number,
    private readonly log: IngestLogger = { warn: () => undefined },
  ) {}

  /** Returns how many alarms were opened. */
  async run(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - this.afterS * 1000);
    const devices = await this.store.findSilent(cutoff, BATCH);
    let opened = 0;
    for (const device of devices) {
      try {
        if ((await this.store.openSilent(device, now, cutoff)) === 'opened') opened++;
      } catch (error) {
        // One failing device must not stop the sweep for the others.
        this.log.warn(
          `silent check failed for ${device.deviceId}: ${error instanceof Error ? error.message : 'error'}`,
        );
      }
    }
    return opened;
  }
}
