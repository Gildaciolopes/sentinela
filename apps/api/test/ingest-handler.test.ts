import { decodeFrame, decodeMessage, encodeFrame } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';
import { IngestHandler } from '../src/ingest/ingest-handler.js';
import {
  alarmFrame,
  anomalyFrame,
  DEVICE,
  FakeStore,
  helloFrame,
  telemetryFrame,
} from './ingest-fakes.js';

function setup() {
  const store = new FakeStore();
  const acks: { deviceId: string; boot: number; event: number }[] = [];
  const order: string[] = [];
  const handler = new IngestHandler(store, (deviceId, frame) => {
    const decoded = decodeFrame(frame);
    if (!decoded.ok) throw new Error('server sent an invalid frame');
    const v = new DataView(decoded.frame.payload.buffer, decoded.frame.payload.byteOffset);
    expect(decoded.frame.type).toBe(0x80);
    acks.push({ deviceId, boot: v.getUint32(0, true), event: v.getUint32(4, true) });
    order.push('ack');
    return Promise.resolve();
  });
  const origRecord = store.recordAlarmEvent.bind(store);
  store.recordAlarmEvent = (d, e, n) => {
    order.push('store');
    return origRecord(d, e, n);
  };
  return { store, handler, acks, order };
}

describe('IngestHandler: alarm events (protocol rule 7)', () => {
  it('stores a raise and acknowledges it with its boot and event id', async () => {
    const { store, handler, acks, order } = setup();
    await handler.handleUp('sim-door-01', alarmFrame({ bootId: 77, eventId: 5, value: 12 }));
    expect(store.events).toHaveLength(1);
    expect(store.events[0]).toMatchObject({
      bootId: 77n,
      eventId: 5n,
      code: 'DOOR_OPEN',
      kind: 'RAISE',
    });
    expect(acks).toEqual([{ deviceId: 'sim-door-01', boot: 77, event: 5 }]);
    // acknowledged after the write, so a failed write is retried by the device
    expect(order).toEqual(['store', 'ack']);
    expect(handler.counters).toMatchObject({ stored: 1, acks: 1 });
  });

  it('acknowledges an event of an unknown device and stores nothing', async () => {
    const { store, handler, acks } = setup();
    store.device = null;
    await handler.handleUp('sim-ghost-01', alarmFrame({ bootId: 9, eventId: 2 }));
    expect(store.events).toHaveLength(0);
    expect(acks).toEqual([{ deviceId: 'sim-ghost-01', boot: 9, event: 2 }]);
    expect(handler.counters).toMatchObject({ unknown_device: 1, acks: 1, stored: 0 });
  });

  it('acknowledges a duplicate again without counting it as stored', async () => {
    const { store, handler, acks } = setup();
    store.alarmResult = 'duplicate';
    await handler.handleUp('sim-door-01', alarmFrame({ bootId: 3, eventId: 4 }));
    await handler.handleUp('sim-door-01', alarmFrame({ bootId: 3, eventId: 4 }));
    expect(acks).toHaveLength(2);
    expect(handler.counters).toMatchObject({ duplicates: 2, stored: 0, acks: 2 });
  });

  it('acknowledges and keeps raw an event with a code from newer firmware', async () => {
    const { store, handler, acks } = setup();
    await handler.handleUp('sim-door-01', alarmFrame({ bootId: 3, eventId: 8, code: 42, kind: 9 }));
    expect(acks).toEqual([{ deviceId: 'sim-door-01', boot: 3, event: 8 }]);
    expect(store.events[0]).toMatchObject({ code: 'UNKNOWN', kind: 'UNKNOWN', eventId: 8n });
    expect(store.events[0]?.raw).toHaveLength(24);
  });

  it('keeps a known code on a channel out of range raw-only (never an alarm) and acknowledges', async () => {
    const { store, handler, acks } = setup();
    await handler.handleUp(
      'sim-door-01',
      alarmFrame({ bootId: 3, eventId: 9, code: 1, channel: 9, kind: 1 }),
    );
    expect(acks).toEqual([{ deviceId: 'sim-door-01', boot: 3, event: 9 }]);
    expect(store.events).toHaveLength(1);
    expect(store.events[0]).toMatchObject({ code: 'UNKNOWN', kind: 'UNKNOWN', channel: 9 });
    expect(store.events[0]?.raw).toHaveLength(24);
  });

  it('acknowledges but does not store an event with the reserved boot id 0', async () => {
    const { store, handler, acks } = setup();
    await handler.handleUp('sim-door-01', alarmFrame({ bootId: 0, eventId: 1 }));
    expect(store.events).toHaveLength(0);
    expect(acks).toHaveLength(1);
  });

  it('does not acknowledge when the write fails, so the device resends', async () => {
    const { store, handler, acks } = setup();
    store.failWrites = true;
    await expect(
      handler.handleUp('sim-door-01', alarmFrame({ bootId: 3, eventId: 1 })),
    ).rejects.toThrow('database down');
    expect(acks).toHaveLength(0);
  });

  it('a failing ACK publish is counted, never thrown', async () => {
    const store = new FakeStore();
    const warnings: string[] = [];
    const handler = new IngestHandler(store, () => Promise.reject(new Error('broker gone')), {
      warn: (m) => warnings.push(m),
    });
    await handler.handleUp('sim-door-01', alarmFrame({ bootId: 3, eventId: 1 }));
    expect(handler.counters.errors).toBe(1);
    expect(warnings[0]).toContain('broker gone');
  });

  it('converts the device clock only when it was synced', async () => {
    const { store, handler } = setup();
    await handler.handleUp('sim-door-01', alarmFrame({ bootId: 1, eventId: 1, epochS: 0 }));
    await handler.handleUp(
      'sim-door-01',
      alarmFrame({ bootId: 1, eventId: 2, epochS: 1_700_000_000 }),
    );
    expect(store.events[0]?.deviceTime).toBeNull();
    expect(store.events[1]?.deviceTime?.toISOString()).toBe('2023-11-14T22:13:20.000Z');
  });

  it('keeps ACK sequence numbers rolling and every ACK a valid frame', async () => {
    const { handler, acks } = setup();
    for (let i = 1; i <= 3; i++) {
      await handler.handleUp('sim-door-01', alarmFrame({ bootId: 1, eventId: i }));
    }
    expect(acks.map((a) => a.event)).toEqual([1, 2, 3]);
  });
});

describe('IngestHandler: other frames', () => {
  it('counts a corrupt frame and a short frame as bad_frame and does nothing else', async () => {
    const { store, handler, acks } = setup();
    const frame = alarmFrame({ bootId: 1, eventId: 1 });
    frame[10] = (frame[10] ?? 0) ^ 0xff; // CRC no longer matches
    await handler.handleUp('sim-door-01', frame);
    await handler.handleUp('sim-door-01', new Uint8Array([1, 2, 3]));
    expect(handler.counters.bad_frame).toBe(2);
    expect(store.calls).toEqual([]);
    expect(acks).toHaveLength(0); // an invalid CRC is never acknowledged
  });

  it('records HELLO with the firmware version and boot id', async () => {
    const { store, handler } = setup();
    await handler.handleUp('sim-door-01', helloFrame(0xfffffff0));
    expect(store.hellos).toEqual([{ fwVersion: '1.2.3', bootId: 0xfffffff0n, configVersion: 0 }]);
  });

  it('records telemetry: centi-degrees, door, power, alarm mask and device time', async () => {
    const { store, handler } = setup();
    await handler.handleUp('sim-door-01', telemetryFrame(5, 1_700_000_000));
    expect(store.telemetry[0]).toMatchObject({
      counter: 5n,
      temps: [450, -32768, -32768, -32768],
      door: 'OPEN',
      power: 'MAINS',
      activeAlarms: 0b1000,
    });
    expect(store.telemetry[0]?.deviceTime?.toISOString()).toBe('2023-11-14T22:13:20.000Z');
  });

  it('counts duplicate telemetry', async () => {
    const { store, handler } = setup();
    store.telemetryResult = 'duplicate';
    await handler.handleUp('sim-door-01', telemetryFrame(5));
    expect(handler.counters).toMatchObject({ duplicates: 1, stored: 0 });
  });

  it('counts a repeated counter below the latest stored one (reboot with a lost HELLO)', async () => {
    const store = new FakeStore();
    const warnings: string[] = [];
    const handler = new IngestHandler(store, () => Promise.resolve(), {
      warn: (m) => warnings.push(m),
    });
    store.telemetryResult = 'duplicate-lower-counter';
    await handler.handleUp('sim-door-01', telemetryFrame(2));
    expect(handler.counters).toMatchObject({
      telemetry_duplicate_counter: 1,
      duplicates: 1,
      stored: 0,
    });
    expect(warnings).toHaveLength(1);
  });

  it('drops HELLO and telemetry of an unknown device, counted', async () => {
    const { store, handler } = setup();
    store.device = null;
    await handler.handleUp('nobody-01', helloFrame());
    await handler.handleUp('nobody-01', telemetryFrame());
    expect(handler.counters.unknown_device).toBe(2);
    expect(store.hellos).toHaveLength(0);
  });

  it('ignores a CRC-valid frame of an unknown type and a bad-length telemetry', async () => {
    const { store, handler } = setup();
    await handler.handleUp('sim-door-01', encodeFrame(0x55, 1, new Uint8Array(3)));
    await handler.handleUp('sim-door-01', encodeFrame(0x02, 1, new Uint8Array(5)));
    expect(handler.counters).toMatchObject({ ignored: 1, bad_frame: 1 });
    expect(store.calls).toEqual([]);
  });

  it('a clear is delivered like a raise (ordering is decided in the store)', async () => {
    const { store, handler } = setup();
    await handler.handleUp('sim-door-01', alarmFrame({ bootId: 1, eventId: 6, kind: 2, value: 9 }));
    expect(store.events[0]).toMatchObject({ kind: 'CLEAR', value: 9 });
  });
});

describe('IngestHandler: status topic', () => {
  const text = (s: string) => new TextEncoder().encode(s);

  it('sets the online flag', async () => {
    const { store, handler } = setup();
    await handler.handleStatus('sim-door-01', text('online'));
    await handler.handleStatus('sim-door-01', text('offline\n'));
    expect(store.online).toEqual([true, false]);
  });

  it('ignores other payloads and unknown devices', async () => {
    const { store, handler } = setup();
    await handler.handleStatus('sim-door-01', text('maybe'));
    store.device = null;
    await handler.handleStatus('x-device-1', text('online'));
    expect(store.online).toEqual([]);
    expect(handler.counters).toMatchObject({ ignored: 1, unknown_device: 1 });
  });
});

describe('IngestHandler: counters', () => {
  it('drains and zeroes', async () => {
    const { handler } = setup();
    await handler.handleUp('sim-door-01', helloFrame());
    expect(handler.drainCounters().frames).toBe(1);
    expect(handler.counters.frames).toBe(0);
  });

  it('decodeMessage agrees on the test frames (guards the fixtures)', () => {
    const decoded = decodeFrame(alarmFrame({ bootId: 1, eventId: 1 }));
    expect(decoded.ok && decodeMessage(decoded.frame).ok).toBe(true);
  });
});

describe('IngestHandler: anomaly events', () => {
  it('stores a sound raise as an ANOMALY event on channel 0 and acknowledges it', async () => {
    const { store, handler, acks, order } = setup();
    await handler.handleUp(
      'sim-door-01',
      anomalyFrame({ bootId: 77, eventId: 5, channel: 0, epochS: 1765370000 }),
    );
    expect(store.events).toHaveLength(1);
    expect(store.events[0]).toMatchObject({
      bootId: 77n,
      eventId: 5n,
      code: 'ANOMALY',
      channel: 0,
      kind: 'RAISE',
      value: 7.42,
      threshold: 4,
      deviceTime: new Date(1765370000 * 1000),
    });
    expect(store.events[0]?.raw).toBeUndefined();
    expect(acks).toEqual([{ deviceId: 'sim-door-01', boot: 77, event: 5 }]);
    expect(order).toEqual(['store', 'ack']);
    expect(handler.counters).toMatchObject({ stored: 1, acks: 1 });
  });

  it('a vibration raise then clear are two events on channel 1, in arrival order', async () => {
    const { store, handler, acks } = setup();
    await handler.handleUp('sim-door-01', anomalyFrame({ bootId: 4, eventId: 1, channel: 1 }));
    await handler.handleUp(
      'sim-door-01',
      anomalyFrame({ bootId: 4, eventId: 2, channel: 1, kind: 2, scoreX100: 180, topBand: 255 }),
    );
    expect(store.events.map((e) => [e.code, e.channel, e.kind, e.value])).toEqual([
      ['ANOMALY', 1, 'RAISE', 7.42],
      ['ANOMALY', 1, 'CLEAR', 1.8],
    ]);
    expect(acks).toHaveLength(2);
  });

  it('acknowledges an anomaly of an unknown device and a duplicate, storing nothing new', async () => {
    const { store, handler, acks } = setup();
    store.device = null;
    await handler.handleUp('sim-ghost-01', anomalyFrame({ bootId: 9, eventId: 2 }));
    expect(store.events).toHaveLength(0);
    store.device = DEVICE;
    store.alarmResult = 'duplicate';
    await handler.handleUp('sim-door-01', anomalyFrame({ bootId: 9, eventId: 2 }));
    expect(acks).toHaveLength(2);
    expect(handler.counters).toMatchObject({ unknown_device: 1, duplicates: 1, acks: 2 });
  });

  it('keeps an undecodable anomaly (bad channel or kind) raw-only and acknowledges it', async () => {
    const { store, handler, acks } = setup();
    await handler.handleUp('sim-door-01', anomalyFrame({ bootId: 3, eventId: 8, channel: 5 }));
    await handler.handleUp('sim-door-01', anomalyFrame({ bootId: 3, eventId: 9, kind: 7 }));
    expect(acks).toEqual([
      { deviceId: 'sim-door-01', boot: 3, event: 8 },
      { deviceId: 'sim-door-01', boot: 3, event: 9 },
    ]);
    expect(store.events).toHaveLength(2);
    for (const e of store.events) {
      expect(e).toMatchObject({ code: 'UNKNOWN', kind: 'UNKNOWN', value: null });
      expect(e.raw).toHaveLength(24);
    }
  });

  it('does not acknowledge a wrong-length anomaly frame, and does not acknowledge when the write fails', async () => {
    const { store, handler, acks } = setup();
    await handler.handleUp('sim-door-01', anomalyFrame({ bootId: 3, eventId: 1, length: 23 }));
    expect(acks).toHaveLength(0);
    expect(store.events).toHaveLength(0);
    store.failWrites = true;
    await expect(
      handler.handleUp('sim-door-01', anomalyFrame({ bootId: 3, eventId: 2 })),
    ).rejects.toThrow('database down');
    expect(acks).toHaveLength(0);
  });

  it('boot id 0 is reserved: acknowledged, not stored', async () => {
    const { store, handler, acks } = setup();
    await handler.handleUp('sim-door-01', anomalyFrame({ bootId: 0, eventId: 1 }));
    expect(store.events).toHaveLength(0);
    expect(acks).toHaveLength(1);
  });
});
