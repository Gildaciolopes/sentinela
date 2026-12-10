import { Inject, Injectable } from '@nestjs/common';
import { AlarmChangeSink } from '../alerts/alerts.runtime.js';
import type { AlarmEventType } from '../alerts/planner.js';
import type { ConfigResult } from '@sentinela/schemas';
import type { AppTx } from '../db/clients.js';
import { PrismaService } from '../db/prisma.service.js';
import { writeAudit } from '../audit/audit.js';
import {
  MAX_CONFIG_VERSION,
  nextConfigVersion,
  resultKind,
  toNumber,
} from '../devices/config-logic.js';
import { AnnounceGate } from './announce-gate.js';
import { decideClear, decideRaise } from './alarm-state.js';
import { DeviceDirectory } from './device-directory.js';
import type {
  AlarmEventData,
  HelloData,
  IngestDevice,
  IngestStore,
  RecordResult,
  TelemetryData,
  TelemetryResult,
} from './types.js';

type Tx = AppTx;

/** Most the ingestion path waits for Redis after a commit. */
const ANNOUNCE_WAIT_MS = 1500;

/** An alarm transition committed by a transaction; announced to the alert pipeline afterwards. */
interface Change {
  type: AlarmEventType;
  tenantId: string;
  alarmId: string;
}

/** The server-generated DEVICE_SILENT events live under this boot id, with a per-device sequence. */
const SERVER_BOOT = 0n;

/**
 * Prisma implementation of {@link IngestStore}. The device is found through the directory (the
 * one unscoped lookup); every read and write after that carries the device's `tenantId`, so the
 * tenant safety net applies to all of it. Each message is one transaction: a reading or event and
 * the device's presence either both commit or neither does.
 */
@Injectable()
export class PrismaIngestStore implements IngestStore {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(DeviceDirectory) private readonly directory: DeviceDirectory,
    @Inject(AlarmChangeSink) private readonly sink: AlarmChangeSink,
  ) {}

  private readonly gate = new AnnounceGate(ANNOUNCE_WAIT_MS);

  /**
   * Announces committed transitions: notification planning and live updates. Runs after the
   * transaction, so a rolled-back write is never announced; a failure here is absorbed by the sink
   * (the alarm is stored and the alert sweep recovers it).
   */
  private async announce(changes: readonly Change[]): Promise<void> {
    if (changes.length === 0) return;
    // Bounded wait with a circuit breaker (see AnnounceGate): with Redis down the queue add would
    // wait for it, and the device's ACK (sent after this returns) must not. The announcement
    // carries on in the background and the 5-minute sweep recovers a transition whose job was
    // never queued.
    await this.gate.run(async () => {
      for (const c of changes) await this.sink.changed(c.type, c.tenantId, c.alarmId);
    });
  }

  findDevice(deviceId: string): Promise<IngestDevice | null> {
    return this.directory.findByDeviceId(deviceId);
  }

  findSilent(cutoff: Date, limit: number): Promise<IngestDevice[]> {
    return this.directory.findSilent(cutoff, limit);
  }

  async recordHello(device: IngestDevice, hello: HelloData, now: Date): Promise<void> {
    const changes: Change[] = [];
    await this.prisma.client.$transaction(async (tx) => {
      await this.touch(tx, device, now, changes, {
        fwVersion: hello.fwVersion,
        bootId: hello.bootId,
        configVersion: BigInt(hello.configVersion),
      });
    });
    await this.announce(changes);
  }

  async recordTelemetry(
    device: IngestDevice,
    data: TelemetryData,
    now: Date,
  ): Promise<TelemetryResult> {
    const changes: Change[] = [];
    const result = await this.prisma.client.$transaction(async (tx) => {
      const bootId = device.bootId ?? SERVER_BOOT;
      const { count } = await tx.reading.createMany({
        data: [
          {
            tenantId: device.tenantId,
            siteId: device.siteId,
            deviceId: device.id,
            receivedAt: now,
            deviceTime: data.deviceTime,
            bootId,
            counter: data.counter,
            temps: data.temps,
            door: data.door,
            power: data.power,
            batteryMv: data.batteryMv,
            activeAlarms: data.activeAlarms,
          },
        ],
        skipDuplicates: true,
      });
      await this.touch(tx, device, now, changes);
      if (count > 0) return 'stored' as const;
      const latest = await tx.reading.aggregate({
        where: { tenantId: device.tenantId, deviceId: device.id, bootId },
        _max: { counter: true },
      });
      const top = latest._max.counter;
      return top !== null && top > data.counter
        ? ('duplicate-lower-counter' as const)
        : ('duplicate' as const);
    });
    await this.announce(changes);
    return result;
  }

  async recordAlarmEvent(
    device: IngestDevice,
    event: AlarmEventData,
    now: Date,
  ): Promise<RecordResult> {
    const changes: Change[] = [];
    const result = await this.prisma.client.$transaction(async (tx) => {
      const { tenantId, siteId } = device;
      const { count } = await tx.alarmEvent.createMany({
        data: [
          {
            tenantId,
            siteId,
            deviceId: device.id,
            bootId: event.bootId,
            eventId: event.eventId,
            code: event.code,
            channel: event.channel,
            kind: event.kind,
            value: event.value,
            threshold: event.threshold,
            deviceTime: event.deviceTime,
            receivedAt: now,
            ...(event.raw ? { raw: new Uint8Array(event.raw) } : {}),
          },
        ],
        skipDuplicates: true,
      });
      await this.touch(tx, device, now, changes);
      // A duplicate was applied the first time; re-applying it could reopen what a later event closed.
      if (count === 0) return 'duplicate' as const;
      // Raw-only events never touch alarms; the channel check is defence in depth (the decoder
      // already rejects anything outside 0..3 before it gets here).
      if (event.code === 'UNKNOWN' || event.kind === 'UNKNOWN') return 'stored' as const;
      if (!Number.isInteger(event.channel) || event.channel < 0 || event.channel > 3) {
        return 'stored' as const;
      }

      const key = { tenantId, deviceId: device.id, code: event.code, channel: event.channel };
      const open = await tx.alarm.findFirst({
        where: { ...key, state: 'OPEN' },
        select: { id: true, openBootId: true, openEventId: true, peakValue: true },
      });

      if (event.kind === 'RAISE') {
        const later = open
          ? null
          : await tx.alarmEvent.findFirst({
              where: {
                ...key,
                bootId: event.bootId,
                eventId: { gt: event.eventId },
                // Raw-only rows carry no meaning for this alarm.
                kind: { in: ['RAISE', 'CLEAR'] },
              },
              orderBy: { eventId: 'asc' },
              select: { kind: true, eventId: true },
            });
        const decision = decideRaise(open, later);
        if (decision.action === 'open' || decision.action === 'open-closed') {
          const closed = decision.action === 'open-closed';
          const made = await tx.alarm.createManyAndReturn({
            data: [
              {
                tenantId,
                siteId,
                deviceId: device.id,
                code: event.code,
                channel: event.channel,
                state: closed ? 'CLOSED' : 'OPEN',
                openedAt: now,
                ...(closed ? { closedAt: now, closeEventId: decision.closeEventId } : {}),
                peakValue: event.value,
                threshold: event.threshold,
                openBootId: event.bootId,
                openEventId: event.eventId,
              },
            ],
            skipDuplicates: true,
            select: { id: true },
          });
          for (const a of made) {
            changes.push({ type: 'opened', tenantId, alarmId: a.id });
            if (closed) changes.push({ type: 'closed', tenantId, alarmId: a.id });
          }
        }
        return 'stored' as const;
      }

      const decision = decideClear(open, {
        bootId: event.bootId,
        eventId: event.eventId,
        value: event.value,
      });
      if (decision.action === 'close' && open) {
        const { count: closedCount } = await tx.alarm.updateMany({
          where: { id: open.id, tenantId, state: 'OPEN' },
          data: {
            state: 'CLOSED',
            closedAt: now,
            closeEventId: event.eventId,
            peakValue: decision.peakValue,
          },
        });
        if (closedCount === 1) changes.push({ type: 'closed', tenantId, alarmId: open.id });
      }
      return 'stored' as const;
    });
    await this.announce(changes);
    return result;
  }

  async setOnline(device: IngestDevice, online: boolean): Promise<void> {
    await this.prisma.client.device.updateMany({
      where: { id: device.id, tenantId: device.tenantId },
      data: { online },
    });
  }

  /**
   * A device answered a CONFIG. The result is kept as the last answer and the resend backoff
   * restarts. An `applied` for the version the owner wants (the row's current version) also
   * becomes the applied version, with the values the device now runs. A result for an unknown
   * device or one without configuration is ignored. `applied` also means the device runs that
   * version now, so the version a later save must exceed moves with it (HELLO reports it again
   * after a reboot).
   *
   * A `stale` answer for the desired version means the device already runs a newer one (the
   * server's version fell behind it). The desired version is raised above the version the device
   * reported, keeping the same values, so the next send is accepted; this is audited as a system
   * action (`device.config.rebase`). Returns true in that case: the caller must send it again.
   */
  async recordConfigResult(
    device: IngestDevice,
    version: number,
    result: ConfigResult,
    now: Date,
  ): Promise<boolean> {
    const { tenantId } = device;
    return this.prisma.client.$transaction(async (tx) => {
      const row = await tx.deviceConfig.findFirst({
        where: { tenantId, deviceId: device.id },
        select: { id: true, version: true, values: true },
      });
      if (!row) return false;
      const desired = toNumber(row.version);
      const current = version === desired;
      await tx.deviceConfig.updateMany({
        where: { id: row.id, tenantId },
        data: {
          lastResultVersion: BigInt(version),
          lastResult: resultKind(result),
          lastResultAt: now,
          sendAttempts: 0,
          ...(result === 'applied' && current
            ? { appliedVersion: BigInt(version), appliedAt: now, appliedValues: row.values ?? {} }
            : {}),
        },
      });
      if (result === 'applied') {
        if (current) {
          // The limits history of the temperature report: one row per applied version (a repeated
          // answer for the same version, e.g. after a resend, keeps the first time).
          await tx.deviceConfigHistory.createMany({
            data: [
              {
                tenantId,
                deviceId: device.id,
                version: BigInt(version),
                values: row.values ?? {},
                appliedAt: now,
              },
            ],
            skipDuplicates: true,
          });
        }
        await tx.device.updateMany({
          where: { id: device.id, tenantId, configVersion: { lt: BigInt(version) } },
          data: { configVersion: BigInt(version) },
        });
        return false;
      }
      if (result !== 'stale' || !current) return false;

      const dev = await tx.device.findFirst({
        where: { id: device.id, tenantId },
        select: { configVersion: true },
      });
      const next = nextConfigVersion(desired, dev ? toNumber(dev.configVersion) : 0);
      if (next > MAX_CONFIG_VERSION) return false;
      const { count } = await tx.deviceConfig.updateMany({
        where: { id: row.id, tenantId, version: row.version },
        data: { version: BigInt(next), lastSentAt: null, sendAttempts: 0 },
      });
      if (count === 0) return false;
      await writeAudit(tx, {
        tenantId,
        actorUserId: null,
        actorRole: null,
        action: 'device.config.rebase',
        entityType: 'Device',
        entityId: device.id,
        data: { from: desired, to: next, deviceVersion: dev ? toNumber(dev.configVersion) : 0 },
      });
      return true;
    });
  }

  async openSilent(device: IngestDevice, now: Date, cutoff: Date): Promise<'opened' | 'skipped'> {
    const changes: Change[] = [];
    const result = await this.prisma.client.$transaction(async (tx) => {
      const { tenantId, siteId } = device;
      // Re-check the silence under the row lock: a message that arrived after the sweep read its
      // list must win, otherwise the alarm would stay open until the next message.
      const stale = await tx.device.updateMany({
        where: {
          id: device.id,
          tenantId,
          OR: [{ lastSeenAt: { lt: cutoff } }, { lastSeenAt: null, createdAt: { lt: cutoff } }],
        },
        data: { online: false },
      });
      if (stale.count === 0) return 'skipped' as const;
      const open = await tx.alarm.findFirst({
        where: { tenantId, deviceId: device.id, code: 'DEVICE_SILENT', state: 'OPEN' },
        select: { id: true },
      });
      if (open) return 'skipped' as const;
      const eventId = await this.nextServerEventId(tx, device);
      const created = await tx.alarm.createManyAndReturn({
        data: [
          {
            tenantId,
            siteId,
            deviceId: device.id,
            code: 'DEVICE_SILENT',
            channel: 0,
            state: 'OPEN',
            openedAt: now,
            openBootId: SERVER_BOOT,
            openEventId: eventId,
          },
        ],
        skipDuplicates: true, // the partial unique index: another process opened it first
        select: { id: true },
      });
      const first = created[0];
      if (!first) return 'skipped' as const;
      changes.push({ type: 'opened', tenantId, alarmId: first.id });
      await tx.alarmEvent.createMany({
        data: [
          {
            tenantId,
            siteId,
            deviceId: device.id,
            bootId: SERVER_BOOT,
            eventId,
            code: 'DEVICE_SILENT',
            channel: 0,
            kind: 'RAISE',
            receivedAt: now,
          },
        ],
        skipDuplicates: true,
      });
      return 'opened' as const;
    });
    await this.announce(changes);
    return result;
  }

  /** Presence: any valid message proves the device is alive, so it also ends a silence alarm. */
  private async touch(
    tx: Tx,
    device: IngestDevice,
    now: Date,
    changes: Change[],
    extra: { fwVersion?: string; bootId?: bigint; configVersion?: bigint } = {},
  ): Promise<void> {
    const { tenantId, siteId } = device;
    await tx.device.update({
      where: { id: device.id, tenantId },
      data: { lastSeenAt: now, online: true, ...extra },
    });
    const silent = await tx.alarm.findFirst({
      where: { tenantId, deviceId: device.id, code: 'DEVICE_SILENT', state: 'OPEN' },
      select: { id: true },
    });
    if (!silent) return;
    const eventId = await this.nextServerEventId(tx, device);
    await tx.alarmEvent.createMany({
      data: [
        {
          tenantId,
          siteId,
          deviceId: device.id,
          bootId: SERVER_BOOT,
          eventId,
          code: 'DEVICE_SILENT',
          channel: 0,
          kind: 'CLEAR',
          receivedAt: now,
        },
      ],
      skipDuplicates: true,
    });
    const { count } = await tx.alarm.updateMany({
      where: { id: silent.id, tenantId, state: 'OPEN' },
      data: { state: 'CLOSED', closedAt: now, closeEventId: eventId },
    });
    if (count === 1) changes.push({ type: 'closed', tenantId, alarmId: silent.id });
  }

  private async nextServerEventId(tx: Tx, device: IngestDevice): Promise<bigint> {
    const { _max } = await tx.alarmEvent.aggregate({
      where: { tenantId: device.tenantId, deviceId: device.id, bootId: SERVER_BOOT },
      _max: { eventId: true },
    });
    return (_max.eventId ?? 0n) + 1n;
  }
}
