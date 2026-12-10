import { decodeConfig, decodeFrame } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';
import {
  ConfigSender,
  type ConfigSendStore,
  type DesiredConfig,
} from '../src/ingest/config-sender.js';
import { configState, type ConfigRow } from '../src/devices/config-logic.js';
import { IngestHandler } from '../src/ingest/ingest-handler.js';
import type { IngestDevice } from '../src/ingest/types.js';
import { configResultFrame, DEVICE, FakeStore, helloFrame } from './ingest-fakes.js';

const NOW = new Date('2026-12-10T12:00:00Z');
const values = {
  probes: [
    { highC: 3, lowC: null, hysteresisC: 1, raiseDelayS: 60, clearDelayS: 60 },
    { highC: 8, lowC: -20, hysteresisC: 1, raiseDelayS: 900, clearDelayS: 60 },
  ],
  doorMaxOpenS: 300,
  powerLossDelayS: 30,
  faultDelayS: 120,
  telemetryIntervalS: 60,
};

/** A DesiredConfig as the row the state rule reads (the fields the rule needs are the same). */
const toRow = (d: DesiredConfig): ConfigRow => ({
  ...d,
  updatedAt: NOW,
  appliedAt: d.appliedVersion === null ? null : NOW,
  appliedValues: null,
  lastResultAt: null,
});

class FakeConfigStore implements ConfigSendStore {
  desired: DesiredConfig | null = {
    version: 4,
    values,
    appliedVersion: null,
    lastResult: null,
    lastResultVersion: null,
    lastSentAt: null,
    sendAttempts: 0,
    deviceConfigVersion: 0,
    probeCount: 2,
    online: true,
  };
  due: IngestDevice[] = [DEVICE];
  marked: { version: number; at: Date }[] = [];
  dueNows: Date[] = [];

  findDevice(deviceId: string) {
    return Promise.resolve(deviceId === DEVICE.deviceId ? DEVICE : null);
  }
  loadDesired() {
    return Promise.resolve(this.desired);
  }
  markSent(_d: IngestDevice, version: number, at: Date) {
    this.marked.push({ version, at });
    if (this.desired) {
      this.desired = {
        ...this.desired,
        lastSentAt: at,
        sendAttempts: this.desired.sendAttempts + 1,
      };
    }
    return Promise.resolve();
  }
  findDue(now: Date) {
    this.dueNows.push(now);
    return Promise.resolve(this.due);
  }
}

function setup() {
  const store = new FakeConfigStore();
  const published: { deviceId: string; frame: Uint8Array }[] = [];
  const queued: string[] = [];
  const sender = new ConfigSender(
    store,
    (deviceId, frame) => {
      published.push({ deviceId, frame });
      return Promise.resolve();
    },
    {
      enqueue: (deviceId) => {
        queued.push(deviceId);
        return Promise.resolve();
      },
    },
  );
  return { store, published, queued, sender };
}

const decodePublished = (frame: Uint8Array) => {
  const f = decodeFrame(frame);
  if (!f.ok) throw new Error('bad frame');
  const c = decodeConfig(f.frame);
  if (!c.ok) throw new Error('bad config');
  return c.config;
};

describe('ConfigSender.trigger (send on change)', () => {
  it('publishes the desired configuration and records the send', async () => {
    const { store, published, sender } = setup();
    expect(await sender.trigger(DEVICE.deviceId, NOW)).toBe(true);
    expect(published).toHaveLength(1);
    expect(published[0]!.deviceId).toBe(DEVICE.deviceId);
    const sent = decodePublished(published[0]!.frame);
    expect(sent.configVersion).toBe(4);
    expect(sent.probes[0]).toMatchObject({ highC: 3, lowC: null, raiseDelayS: 60 });
    expect(sent.probes[1]).toMatchObject({ highC: 8, lowC: -20 });
    expect(store.marked).toEqual([{ version: 4, at: NOW }]);
  });

  it('does not send to an offline device, an unknown device or without a configuration', async () => {
    const { store, published, sender } = setup();
    store.desired = { ...store.desired!, online: false };
    expect(await sender.trigger(DEVICE.deviceId, NOW)).toBe(false);
    expect(await sender.trigger('nobody-01', NOW)).toBe(false);
    store.desired = null;
    expect(await sender.trigger(DEVICE.deviceId, NOW)).toBe(false);
    expect(published).toHaveLength(0);
    expect(store.marked).toHaveLength(0);
  });

  it('does not record a send that failed to publish', async () => {
    const store = new FakeConfigStore();
    const sender = new ConfigSender(store, () => Promise.reject(new Error('broker down')), {
      enqueue: () => Promise.resolve(),
    });
    await expect(sender.trigger(DEVICE.deviceId, NOW)).rejects.toThrow('broker down');
    expect(store.marked).toEqual([]);
  });
});

describe('ConfigSender.sweep (retry cadence)', () => {
  it('resends only after 30 s, until an answer arrives', async () => {
    const { store, published, sender } = setup();
    expect(await sender.sweep(NOW)).toBe(1); // never sent
    expect(store.dueNows[0]).toEqual(NOW);
    expect(await sender.sweep(new Date(NOW.getTime() + 10_000))).toBe(0); // 10 s later
    expect(await sender.sweep(new Date(NOW.getTime() + 30_000))).toBe(1); // 30 s later
    expect(published).toHaveLength(2);
    // The device answers: the desired version is applied, nothing more is sent.
    store.desired = { ...store.desired!, appliedVersion: 4, deviceConfigVersion: 4 };
    expect(await sender.sweep(new Date(NOW.getTime() + 300_000))).toBe(0);
    expect(published).toHaveLength(2);
  });

  it('backs off for a device that never answers: 30 s, 60 s, 120 s ... up to 10 min', async () => {
    const { published, sender } = setup();
    let t = NOW.getTime();
    const gaps: number[] = [];
    for (let i = 0; i < 8; i++) {
      // find the next moment (30 s steps) at which the sweep sends again
      const before = published.length;
      let waited = 0;
      while (published.length === before) {
        await sender.sweep(new Date(t + waited));
        if (published.length === before) waited += 30_000;
      }
      t += waited;
      gaps.push(waited);
    }
    expect(gaps).toEqual([0, 30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
  });

  it('a device whose HELLO reports 0 after an applied config is sent the config again', async () => {
    const { store, published, sender } = setup();
    // Applied v4, and the device was online and confirmed it ...
    store.desired = { ...store.desired!, appliedVersion: 4, deviceConfigVersion: 4 };
    const stateOf = () => configState({ ...toRow(store.desired!), updatedAt: NOW });
    expect(stateOf()).toBe('applied');
    // ... then it rebooted: HELLO reports 0 (the ingest store keeps Device.configVersion).
    store.desired = { ...store.desired, deviceConfigVersion: 0, online: false };
    expect(stateOf()).toBe('pending');
    // The send triggered by the HELLO finds the device offline and is skipped ...
    expect(await sender.trigger(DEVICE.deviceId, NOW)).toBe(false);
    // ... the sweep sends it as soon as the device is online.
    store.desired = { ...store.desired, online: true };
    expect(await sender.sweep(NOW)).toBe(1);
    expect(decodePublished(published[0]!.frame).configVersion).toBe(4);
    // The device answers `applied`, which also restores Device.configVersion.
    store.desired = { ...store.desired, deviceConfigVersion: 4 };
    expect(stateOf()).toBe('applied');
    expect(await sender.sweep(new Date(NOW.getTime() + 600_000))).toBe(0);
  });

  it('stops after a rejection for the desired version', async () => {
    const { store, published, sender } = setup();
    store.desired = { ...store.desired!, lastResult: 'REJECTED', lastResultVersion: 4 };
    expect(await sender.sweep(NOW)).toBe(0);
    expect(published).toHaveLength(0);
  });

  it('skips an offline device', async () => {
    const { store, published, sender } = setup();
    store.desired = { ...store.desired!, online: false };
    expect(await sender.sweep(NOW)).toBe(0);
    expect(published).toHaveLength(0);
  });

  it('a failing device does not stop the others', async () => {
    const { store } = setup();
    const other = { ...DEVICE, id: 'row-2', deviceId: 'sim-door-02' };
    store.due = [DEVICE, other];
    let calls = 0;
    const flaky = new ConfigSender(
      Object.assign(Object.create(store) as FakeConfigStore, {
        loadDesired: () => {
          calls++;
          return calls === 1 ? Promise.reject(new Error('db')) : Promise.resolve(store.desired);
        },
      }),
      () => Promise.resolve(),
      { enqueue: () => Promise.resolve() },
    );
    expect(await flaky.sweep(NOW)).toBe(1);
  });
});

describe('HELLO and CONFIG_RESULT through the ingest handler', () => {
  function handlerSetup() {
    const { store: configStore, queued, sender } = setup();
    const ingest = new FakeStore();
    const handler = new IngestHandler(
      ingest,
      () => Promise.resolve(),
      { warn: () => undefined },
      sender,
    );
    return { configStore, queued, ingest, handler };
  }

  it('queues a send when the device reports another version than the desired one', async () => {
    const { queued, handler } = handlerSetup();
    await handler.handleUp(DEVICE.deviceId, helloFrame(0x1234, 2));
    expect(queued).toEqual([DEVICE.deviceId]);
  });

  it('queues a send when the device rebooted to factory defaults (version 0)', async () => {
    const { configStore, queued, handler } = handlerSetup();
    configStore.desired = { ...configStore.desired!, appliedVersion: 4, deviceConfigVersion: 4 };
    await handler.handleUp(DEVICE.deviceId, helloFrame(0x1234, 0));
    expect(queued).toEqual([DEVICE.deviceId]);
  });

  it('queues nothing when the versions match, there is no configuration, or it was refused', async () => {
    const { configStore, queued, handler } = handlerSetup();
    await handler.handleUp(DEVICE.deviceId, helloFrame(0x1234, 4));
    configStore.desired = null;
    await handler.handleUp(DEVICE.deviceId, helloFrame(0x1234, 0));
    configStore.desired = {
      version: 4,
      values,
      appliedVersion: null,
      lastResult: 'REJECTED',
      lastResultVersion: 4,
      lastSentAt: null,
      sendAttempts: 0,
      deviceConfigVersion: 3,
      probeCount: 2,
      online: true,
    };
    await handler.handleUp(DEVICE.deviceId, helloFrame(0x1234, 3));
    expect(queued).toEqual([]);
  });

  it('a failing config check never undoes the stored HELLO', async () => {
    const ingest = new FakeStore();
    const handler = new IngestHandler(
      ingest,
      () => Promise.resolve(),
      { warn: () => undefined },
      {
        onHello: () => Promise.reject(new Error('redis down')),
        onRebased: () => Promise.resolve(),
      },
    );
    await handler.handleUp(DEVICE.deviceId, helloFrame(0x1234, 1));
    expect(ingest.hellos).toHaveLength(1);
    expect(handler.counters.errors).toBe(1);
  });

  it.each([
    [0, 'applied'],
    [1, 'rejected'],
    [2, 'stale'],
  ] as const)('stores a CONFIG_RESULT with result byte %i as %s', async (byte, name) => {
    const { ingest, handler } = handlerSetup();
    await handler.handleUp(DEVICE.deviceId, configResultFrame(4, byte));
    expect(ingest.configResults).toEqual([{ version: 4, result: name }]);
  });

  it('a STALE answer that rebased the version queues an immediate send; others queue nothing', async () => {
    const { ingest, queued, handler } = handlerSetup();
    await handler.handleUp(DEVICE.deviceId, configResultFrame(4, 2));
    expect(queued).toEqual([]);
    ingest.rebased = true;
    await handler.handleUp(DEVICE.deviceId, configResultFrame(4, 0));
    expect(queued).toEqual([]);
    await handler.handleUp(DEVICE.deviceId, configResultFrame(4, 2));
    expect(queued).toEqual([DEVICE.deviceId]);
  });

  it('ignores a CONFIG_RESULT of an unknown device and counts a bad one', async () => {
    const { ingest, handler } = handlerSetup();
    ingest.device = null;
    await handler.handleUp('nobody-01', configResultFrame(4, 0));
    expect(ingest.configResults).toEqual([]);
    expect(handler.counters.unknown_device).toBe(1);
    ingest.device = DEVICE;
    await handler.handleUp(DEVICE.deviceId, configResultFrame(4, 9));
    expect(ingest.configResults).toEqual([]);
    expect(handler.counters.bad_frame).toBe(1);
  });
});
