import { Inject, Injectable } from '@nestjs/common';
import type { AppTx } from '../db/clients.js';
import { PrismaService } from '../db/prisma.service.js';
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
  ) {}

  findDevice(deviceId: string): Promise<IngestDevice | null> {
    return this.directory.findByDeviceId(deviceId);
  }

  findSilent(cutoff: Date, limit: number): Promise<IngestDevice[]> {
    return this.directory.findSilent(cutoff, limit);
  }

  async recordHello(device: IngestDevice, hello: HelloData, now: Date): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      await this.touch(tx, device, now, { fwVersion: hello.fwVersion, bootId: hello.bootId });
    });
  }

  async recordTelemetry(
    device: IngestDevice,
    data: TelemetryData,
    now: Date,
  ): Promise<TelemetryResult> {
    return this.prisma.client.$transaction(async (tx) => {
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
      await this.touch(tx, device, now);
      if (count > 0) return 'stored';
      const latest = await tx.reading.aggregate({
        where: { tenantId: device.tenantId, deviceId: device.id, bootId },
        _max: { counter: true },
      });
      const top = latest._max.counter;
      return top !== null && top > data.counter ? 'duplicate-lower-counter' : 'duplicate';
    });
  }

  async recordAlarmEvent(
    device: IngestDevice,
    event: AlarmEventData,
    now: Date,
  ): Promise<RecordResult> {
    return this.prisma.client.$transaction(async (tx) => {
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
      await this.touch(tx, device, now);
      // A duplicate was applied the first time; re-applying it could reopen what a later event closed.
      if (count === 0) return 'duplicate';
      // Raw-only events never touch alarms; the channel check is defence in depth (the decoder
      // already rejects anything outside 0..3 before it gets here).
      if (event.code === 'UNKNOWN' || event.kind === 'UNKNOWN') return 'stored';
      if (!Number.isInteger(event.channel) || event.channel < 0 || event.channel > 3) {
        return 'stored';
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
          await tx.alarm.createMany({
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
          });
        }
        return 'stored';
      }

      const decision = decideClear(open, {
        bootId: event.bootId,
        eventId: event.eventId,
        value: event.value,
      });
      if (decision.action === 'close' && open) {
        await tx.alarm.updateMany({
          where: { id: open.id, tenantId, state: 'OPEN' },
          data: {
            state: 'CLOSED',
            closedAt: now,
            closeEventId: event.eventId,
            peakValue: decision.peakValue,
          },
        });
      }
      return 'stored';
    });
  }

  async setOnline(device: IngestDevice, online: boolean): Promise<void> {
    await this.prisma.client.device.updateMany({
      where: { id: device.id, tenantId: device.tenantId },
      data: { online },
    });
  }

  async openSilent(device: IngestDevice, now: Date, cutoff: Date): Promise<'opened' | 'skipped'> {
    return this.prisma.client.$transaction(async (tx) => {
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
      if (stale.count === 0) return 'skipped';
      const open = await tx.alarm.findFirst({
        where: { tenantId, deviceId: device.id, code: 'DEVICE_SILENT', state: 'OPEN' },
        select: { id: true },
      });
      if (open) return 'skipped';
      const eventId = await this.nextServerEventId(tx, device);
      const created = await tx.alarm.createMany({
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
      });
      if (created.count === 0) return 'skipped';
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
      return 'opened';
    });
  }

  /** Presence: any valid message proves the device is alive, so it also ends a silence alarm. */
  private async touch(
    tx: Tx,
    device: IngestDevice,
    now: Date,
    extra: { fwVersion?: string; bootId?: bigint } = {},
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
    await tx.alarm.updateMany({
      where: { id: silent.id, tenantId, state: 'OPEN' },
      data: { state: 'CLOSED', closedAt: now, closeEventId: eventId },
    });
  }

  private async nextServerEventId(tx: Tx, device: IngestDevice): Promise<bigint> {
    const { _max } = await tx.alarmEvent.aggregate({
      where: { tenantId: device.tenantId, deviceId: device.id, bootId: SERVER_BOOT },
      _max: { eventId: true },
    });
    return (_max.eventId ?? 0n) + 1n;
  }
}
