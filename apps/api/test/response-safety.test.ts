import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import type { AlarmBus } from '../src/alerts/alarm-bus.js';
import { AlarmsController } from '../src/alarms/alarms.controller.js';
import type { AlarmsService } from '../src/alarms/alarms.service.js';
import type { Actor } from '../src/auth/actor.js';
import { DevicesController, PlatformDevicesController } from '../src/devices/devices.controller.js';
import type { DevicesService } from '../src/devices/devices.service.js';
import type { ClaimService } from '../src/devices/claim.service.js';
import type { DashboardService } from '../src/devices/dashboard.service.js';

const actor = {} as Actor;

const goodAlarm = {
  id: 'a1',
  siteId: 's1',
  deviceId: 'd1',
  deviceName: 'Camara',
  code: 'TEMP_HIGH',
  channel: 0,
  state: 'OPEN',
  openedAt: '2026-01-01T00:00:00.000Z',
  closedAt: null,
  peakValue: 9,
  threshold: 8,
  ack: null,
};

describe('list responses survive one bad stored row', () => {
  it('alarms: the valid rows are returned, the invalid one is skipped', async () => {
    const service = {
      list: () =>
        Promise.resolve([
          goodAlarm,
          { ...goodAlarm, id: 'a2', code: 'UNKNOWN' },
          { ...goodAlarm, id: 'a3', channel: 9 },
          { ...goodAlarm, id: 'a4' },
        ]),
    } as unknown as AlarmsService;
    const controller = new AlarmsController(service, {} as AlarmBus, {} as never);
    const res = await controller.list(actor, {});
    expect(res.alarms.map((a) => a.id)).toEqual(['a1', 'a4']);
  });

  it('devices: a row that fails the response schema is skipped', async () => {
    const service = {
      list: () => Promise.resolve([{ id: 'broken' }]),
    } as unknown as DevicesService;
    const controller = new DevicesController(
      service,
      {} as ClaimService,
      {} as DashboardService,
      {} as never,
    );
    expect(await controller.list(actor, {})).toEqual({ devices: [] });
  });

  it('readings: a row that fails the response schema is skipped', async () => {
    const service = {
      readings: () => Promise.resolve([{ at: 'not-a-reading' }]),
    } as unknown as DevicesService;
    const controller = new DevicesController(
      service,
      {} as ClaimService,
      {} as DashboardService,
      {} as never,
    );
    expect(await controller.readings(actor, 'd1', {})).toEqual({ readings: [] });
  });
});

describe('POST /platform/devices response headers', () => {
  it('is never cacheable: it carries one-time secrets', () => {
    const handler = Object.getOwnPropertyDescriptor(
      PlatformDevicesController.prototype,
      'provision',
    )?.value as object;
    const headers = Reflect.getMetadata('__headers__', handler) as {
      name: string;
      value: string;
    }[];
    expect(headers).toEqual(
      expect.arrayContaining([
        { name: 'Cache-Control', value: 'no-store' },
        { name: 'Pragma', value: 'no-cache' },
      ]),
    );
  });
});
