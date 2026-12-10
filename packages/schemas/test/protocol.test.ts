import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DeviceIdSchema,
  FrameParser,
  MSG_ACK,
  crc16CcittFalse,
  DeviceConfigSchema,
  decodeConfig,
  decodeFrame,
  decodeMessage,
  deviceTopics,
  encodeAck,
  encodeConfig,
  encodeFrame,
  formatFrame,
  parseDeviceTopic,
  validateDeviceConfig,
} from '../src/index.js';
import type { Frame } from '../src/index.js';

const vectorsPath = fileURLToPath(
  new URL('../../../core/tests/vectors/frames.txt', import.meta.url),
);
const vectors = new Map<string, Uint8Array>();
for (const line of readFileSync(vectorsPath, 'utf8').split('\n')) {
  if (!line.trim() || line.startsWith('#')) continue;
  const [name, hex] = line.trim().split(/\s+/) as [string, string];
  vectors.set(name, Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16))));
}
const v = (name: string): Uint8Array => {
  const bytes = vectors.get(name);
  if (!bytes) throw new Error(`missing vector ${name}`);
  return bytes;
};
const frameOf = (name: string): Frame => {
  const f = decodeFrame(v(name));
  if (!f.ok) throw new Error(`frame rejected: ${f.reason}`);
  return f.frame;
};
const msg = (name: string) => {
  const m = decodeMessage(frameOf(name));
  if (!m.ok) throw new Error(`message rejected: ${m.reason}`);
  return m.message;
};

const BOOT = 0x1a2b3c4d;

describe('crc', () => {
  it('matches the CRC-16/CCITT-FALSE check value', () => {
    expect(crc16CcittFalse(new TextEncoder().encode('123456789'))).toBe(0x29b1);
  });
});

describe('vectors', () => {
  it('has every expected vector', () => {
    expect(vectors.size).toBe(25);
  });

  it('hello', () => {
    expect(msg('hello')).toEqual({
      type: 'hello',
      fwMajor: 0,
      fwMinor: 1,
      fwPatch: 0,
      probeCount: 2,
      bootId: BOOT,
      configVersion: 0,
    });
  });

  it('telemetry_normal', () => {
    expect(msg('telemetry_normal')).toEqual({
      type: 'telemetry',
      counter: 1,
      uptimeS: 60,
      epochS: 1765360800,
      probeCount: 2,
      door: 'closed',
      power: 'mains',
      activeAlarms: [],
      batteryMv: 4100,
      temperaturesC: [3.5, -18.2, null, null],
      temperaturesCenti: [350, -1820, -32768, -32768],
    });
  });

  it('telemetry_no_door_no_battery_one_probe', () => {
    expect(msg('telemetry_no_door_no_battery_one_probe')).toMatchObject({
      counter: 2,
      uptimeS: 120,
      epochS: 0,
      probeCount: 1,
      door: null,
      power: 'mains',
      activeAlarms: [],
      batteryMv: 0,
      temperaturesC: [4.12, null, null, null],
    });
  });

  it('telemetry_alarms_active', () => {
    expect(msg('telemetry_alarms_active')).toMatchObject({
      counter: 4294967295,
      uptimeS: 4294967295,
      epochS: 1765364400,
      probeCount: 4,
      door: 'open',
      power: 'battery',
      activeAlarms: ['DOOR_OPEN', 'POWER_LOSS'],
      batteryMv: 3650,
      temperaturesC: [9.2, null, -55, 125],
    });
  });

  const alarm = (over: object) => ({
    type: 'alarm_event',
    bootId: BOOT,
    epochS: 0,
    channel: 0,
    value: null,
    threshold: null,
    ...over,
  });
  it.each([
    [
      'alarm_temp_high_raise',
      {
        eventId: 1,
        epochS: 1765361700,
        uptimeS: 960,
        code: 'TEMP_HIGH',
        kind: 'raise',
        value: 9.12,
        threshold: 8,
      },
    ],
    [
      'alarm_temp_high_clear',
      {
        eventId: 2,
        epochS: 1765362600,
        uptimeS: 1860,
        code: 'TEMP_HIGH',
        kind: 'clear',
        value: 6.9,
        threshold: 8,
      },
    ],
    [
      'alarm_temp_low_raise_probe3',
      {
        eventId: 3,
        uptimeS: 100,
        code: 'TEMP_LOW',
        channel: 3,
        kind: 'raise',
        value: -25.1,
        threshold: -22,
      },
    ],
    [
      'alarm_probe_fault_raise',
      { eventId: 4, uptimeS: 200, code: 'PROBE_FAULT', channel: 1, kind: 'raise' },
    ],
    [
      'alarm_door_open_raise',
      {
        eventId: 5,
        epochS: 1765361000,
        uptimeS: 300,
        code: 'DOOR_OPEN',
        kind: 'raise',
        value: 5,
        threshold: 5,
      },
    ],
    [
      'alarm_power_loss_clear',
      { eventId: 6, epochS: 1765365000, uptimeS: 4200, code: 'POWER_LOSS', kind: 'clear' },
    ],
  ])('%s', (name, expected) => {
    expect(msg(name)).toEqual(alarm(expected));
  });

  it.each([
    [
      'anomaly_sound_raise',
      {
        eventId: 7,
        epochS: 1765370000,
        uptimeS: 5400,
        channel: 'sound',
        kind: 'raise',
        score: 7.42,
        threshold: 4,
        topBand: 11,
      },
    ],
    [
      'anomaly_vibration_clear',
      {
        eventId: 8,
        epochS: 0,
        uptimeS: 9000,
        channel: 'vibration',
        kind: 'clear',
        score: 1.8,
        threshold: 4,
        topBand: null,
      },
    ],
  ])('%s', (name, expected) => {
    expect(msg(name)).toEqual({ type: 'anomaly_event', bootId: BOOT, ...expected });
  });

  it('rejects an anomaly event with a channel or kind outside the protocol', () => {
    const frame = frameOf('anomaly_sound_raise');
    for (const [offset, value] of [
      [16, 2],
      [17, 0],
      [17, 3],
    ] as const) {
      const payload = frame.payload.slice();
      payload[offset] = value;
      expect(decodeMessage({ ...frame, payload })).toEqual({ ok: false, reason: 'invalid' });
    }
    const band = frame.payload.slice();
    band[22] = 32;
    expect(decodeMessage({ ...frame, payload: band })).toEqual({ ok: false, reason: 'invalid' });
  });

  it('delivers unknown types with a valid CRC but does not decode them', () => {
    for (const name of ['unknown_type_valid_crc', 'empty_payload_unknown_type']) {
      expect(decodeMessage(frameOf(name))).toEqual({ ok: false, reason: 'unknown_type' });
    }
  });

  it('rejects every reject_ vector with the right reason', () => {
    const expected: Record<string, { frame?: string; message?: string }> = {
      reject_bad_crc: { frame: 'bad_crc' },
      reject_bad_version: { frame: 'bad_version' },
      // ACK is server -> device, so a device-message decoder never accepts it at any length.
      reject_bad_length_anomaly: { message: 'bad_length' },
      reject_bad_length_ack: { message: 'bad_length' },
      reject_bad_length_config: { message: 'bad_length' },
      reject_bad_length_telemetry: { message: 'bad_length' },
      reject_oversized_len: { frame: 'oversized' },
    };
    const names = [...vectors.keys()].filter((n) => n.startsWith('reject_'));
    expect([...names].sort()).toEqual(Object.keys(expected).sort());
    for (const name of names) {
      const want = expected[name]!;
      const f = decodeFrame(v(name));
      if (want.frame) {
        expect(f).toEqual({ ok: false, reason: want.frame });
      } else {
        expect(f.ok).toBe(true);
        if (f.ok) expect(decodeMessage(f.frame)).toEqual({ ok: false, reason: want.message });
      }
    }
  });

  it('reject_bad_length_ack is an ACK frame with LEN 9', () => {
    const f = frameOf('reject_bad_length_ack');
    expect(f.type).toBe(MSG_ACK);
    expect(f.payload.length).toBe(9);
    expect(formatFrame(f)).toBe('ACK seq=14 bad_length');
  });

  it('streaming parser never delivers a frame that decodeMessage accepts for reject_ vectors', () => {
    for (const name of [...vectors.keys()].filter((n) => n.startsWith('reject_'))) {
      const frames = new FrameParser().push(v(name));
      expect(
        frames.filter((f) => decodeMessage(f).ok),
        name,
      ).toEqual([]);
    }
  });
});

describe('message validation', () => {
  const patch = (name: string, offset: number, value: number) => {
    const f = frameOf(name);
    const payload = f.payload.slice();
    payload[offset] = value;
    return decodeMessage({ ...f, payload });
  };

  it('flags out-of-range bytes as invalid', () => {
    expect(patch('telemetry_normal', 13, 7)).toEqual({ ok: false, reason: 'invalid' });
    expect(patch('telemetry_normal', 14, 2)).toEqual({ ok: false, reason: 'invalid' });
    expect(patch('telemetry_normal', 15, 0x20)).toEqual({ ok: false, reason: 'invalid' });
    expect(patch('telemetry_normal', 12, 5)).toEqual({ ok: false, reason: 'invalid' });
    expect(patch('alarm_temp_high_raise', 16, 9)).toEqual({ ok: false, reason: 'invalid' });
    expect(patch('alarm_temp_high_raise', 18, 0)).toEqual({ ok: false, reason: 'invalid' });
    expect(patch('alarm_temp_high_raise', 18, 3)).toEqual({ ok: false, reason: 'invalid' });
    expect(patch('alarm_temp_high_raise', 17, 4)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('encode', () => {
  it('round-trips frames', () => {
    const payload = Uint8Array.from([1, 2, 3, 4, 5]);
    expect(decodeFrame(encodeFrame(0x42, 300, payload))).toEqual({
      ok: true,
      frame: { version: 1, type: 0x42, seq: 300 & 0xff, payload },
    });
    expect(decodeFrame(encodeFrame(0x42, 0, new Uint8Array(0))).ok).toBe(true);
  });

  it('enforces MAX_PAYLOAD', () => {
    expect(() => encodeFrame(0x42, 0, new Uint8Array(257))).toThrow(RangeError);
    expect(decodeFrame(encodeFrame(0x42, 0, new Uint8Array(256))).ok).toBe(true);
  });

  it('encodeAck equals the ack vector', () => {
    expect(encodeAck({ bootId: BOOT, eventId: 5 }, 9)).toEqual(v('ack'));
  });

  it('reports structural frame errors', () => {
    const good = v('hello');
    expect(decodeFrame(good.subarray(0, 5))).toEqual({ ok: false, reason: 'too_short' });
    expect(decodeFrame(good.subarray(0, good.length - 1))).toEqual({
      ok: false,
      reason: 'length_mismatch',
    });
    expect(decodeFrame(new Uint8Array([0x00, 1, 2, 3, 0, 0, 0, 0]))).toEqual({
      ok: false,
      reason: 'no_sof',
    });
    expect(decodeFrame(new Uint8Array(0))).toEqual({ ok: false, reason: 'too_short' });
  });
});

describe('formatFrame', () => {
  it('formats an alarm event', () => {
    expect(formatFrame(frameOf('alarm_temp_high_raise'))).toBe(
      'ALARM_EVENT seq=3 boot=1A2B3C4D id=1 TEMP_HIGH ch=0 raise value=9.12C threshold=8.00C',
    );
    expect(formatFrame(frameOf('alarm_door_open_raise'))).toBe(
      'ALARM_EVENT seq=7 boot=1A2B3C4D id=5 DOOR_OPEN ch=0 raise value=5min threshold=5min',
    );
  });

  it('formats an anomaly event', () => {
    expect(formatFrame(frameOf('anomaly_sound_raise'))).toBe(
      'ANOMALY_EVENT seq=30 boot=1A2B3C4D id=7 ANOMALY sound raise score=7.42 threshold=4.00 band=11',
    );
    expect(formatFrame(frameOf('anomaly_vibration_clear'))).toBe(
      'ANOMALY_EVENT seq=31 boot=1A2B3C4D id=8 ANOMALY vibration clear score=1.80 threshold=4.00 band=-',
    );
    expect(formatFrame(frameOf('reject_bad_length_anomaly'))).toBe(
      'ANOMALY_EVENT seq=32 bad_length',
    );
  });

  it('formats the other types', () => {
    expect(formatFrame(frameOf('ack'))).toBe('ACK seq=9 boot=1A2B3C4D id=5');
    expect(formatFrame(frameOf('unknown_type_valid_crc'))).toBe('0x42 seq=10 unknown_type');
    expect(formatFrame(frameOf('hello'))).toContain('HELLO seq=0');
    expect(formatFrame(frameOf('telemetry_normal'))).toContain('temps=[3.50C,-18.20C,-,-]');
  });
});

describe('FrameParser', () => {
  const concat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));

  it('parses byte by byte', () => {
    const p = new FrameParser();
    const out: Frame[] = [];
    for (const name of ['hello', 'telemetry_normal', 'alarm_temp_high_raise', 'ack']) {
      for (const b of v(name)) out.push(...p.push(Uint8Array.of(b)));
    }
    expect(out.map((f) => f.type)).toEqual([0x01, 0x02, 0x03, 0x80]);
    expect(p.counters.delivered).toBe(4);
    expect(p.counters.discardedBytes).toBe(0);
  });

  it('skips garbage before SOF', () => {
    const p = new FrameParser();
    const out = p.push(concat(Uint8Array.of(0x00, 0x11, 0x22), v('hello')));
    expect(out).toHaveLength(1);
    expect(p.counters.discardedBytes).toBe(3);
  });

  it('recovers a good frame after a corrupted one', () => {
    const p = new FrameParser();
    const out = p.push(concat(v('reject_bad_crc'), v('hello')));
    expect(out).toHaveLength(1);
    expect(out[0]!.type).toBe(0x01);
    expect(p.counters.rejected.bad_crc).toBe(1);
    expect(p.counters.delivered).toBe(1);
  });

  it('recovers a good frame behind a stray SOF', () => {
    const p = new FrameParser();
    const out = p.push(concat(Uint8Array.of(0xa5), v('hello')));
    expect(out).toHaveLength(1);
    expect(p.counters.rejected.bad_version).toBe(1);
  });

  it('delivers two frames from one chunk', () => {
    const p = new FrameParser();
    expect(p.push(concat(v('hello'), v('ack')))).toHaveLength(2);
  });

  it('rejects an oversized LEN as soon as the header is in', () => {
    const p = new FrameParser();
    expect(p.push(v('reject_oversized_len'))).toEqual([]);
    expect(p.counters.rejected.oversized).toBe(1);
    // Nothing waits for 257 bytes: a good frame right after is delivered.
    expect(p.push(v('ack'))).toHaveLength(1);
  });

  it('rejects a wrong version and counts it', () => {
    const p = new FrameParser();
    expect(p.push(v('reject_bad_version'))).toEqual([]);
    expect(p.counters.rejected.bad_version).toBe(1);
  });

  it('waits for a split frame', () => {
    const p = new FrameParser();
    const f = v('telemetry_normal');
    expect(p.push(f.subarray(0, 10))).toEqual([]);
    expect(p.push(f.subarray(10))).toHaveLength(1);
  });
});

describe('topics', () => {
  it('builds device topics', () => {
    expect(deviceTopics('fridge-01')).toEqual({
      up: 'sentinela/v1/d/fridge-01/up',
      down: 'sentinela/v1/d/fridge-01/down',
      status: 'sentinela/v1/d/fridge-01/status',
    });
  });

  it('validates device ids', () => {
    for (const ok of ['abc', 'a-b-1', 'a'.repeat(32)]) {
      expect(DeviceIdSchema.safeParse(ok).success).toBe(true);
    }
    for (const bad of ['ab', 'A-bc', 'a_b', 'a'.repeat(33), 'a/b', '']) {
      expect(DeviceIdSchema.safeParse(bad).success).toBe(false);
    }
    expect(() => deviceTopics('a/b')).toThrow();
  });

  it('parses device topics', () => {
    expect(parseDeviceTopic('sentinela/v1/d/fridge-01/up')).toEqual({
      deviceId: 'fridge-01',
      channel: 'up',
    });
    expect(parseDeviceTopic('sentinela/v1/d/fridge-01/status')).toEqual({
      deviceId: 'fridge-01',
      channel: 'status',
    });
    for (const bad of [
      'sentinela/v1/d/fridge-01/other',
      'sentinela/v2/d/fridge-01/up',
      'sentinela/v1/d/AB/up',
      'x',
    ]) {
      expect(parseDeviceTopic(bad)).toBeNull();
    }
  });
});

describe('remote configuration', () => {
  const expected = {
    configVersion: 7,
    probes: [
      { highC: 5, lowC: null, hysteresisC: 1, raiseDelayS: 600, clearDelayS: 60 },
      { highC: -15, lowC: -25, hysteresisC: 2, raiseDelayS: 900, clearDelayS: 120 },
      { highC: 8, lowC: null, hysteresisC: 1, raiseDelayS: 900, clearDelayS: 60 },
      { highC: 8, lowC: null, hysteresisC: 1, raiseDelayS: 900, clearDelayS: 60 },
    ],
    doorMaxOpenS: 180,
    powerLossDelayS: 45,
    faultDelayS: 90,
    telemetryIntervalS: 30,
  };

  it('decodes config_two_probes', () => {
    expect(decodeConfig(frameOf('config_two_probes'))).toEqual({ ok: true, config: expected });
  });

  it('encodes the same values to the vector bytes', () => {
    const { probes, ...rest } = expected;
    expect(encodeConfig({ ...rest, probes: probes.slice(0, 2) }, 20)).toEqual(
      v('config_two_probes'),
    );
  });

  it('rejects a CONFIG of the wrong length', () => {
    expect(decodeConfig(frameOf('reject_bad_length_config'))).toEqual({
      ok: false,
      reason: 'bad_length',
    });
    expect(decodeMessage(frameOf('reject_bad_length_config'))).toEqual({
      ok: false,
      reason: 'bad_length',
    });
  });

  it('decodes CONFIG_RESULT as a device message', () => {
    expect(msg('config_result_applied')).toEqual({
      type: 'config_result',
      configVersion: 7,
      result: 'applied',
    });
    expect(msg('config_result_rejected')).toEqual({
      type: 'config_result',
      configVersion: 8,
      result: 'rejected',
    });
    expect(formatFrame(frameOf('config_result_applied'))).toBe(
      'CONFIG_RESULT seq=21 version=7 result=applied',
    );
  });

  it('decodes the stale result and flags an unknown one', () => {
    const payload = new Uint8Array([9, 0, 0, 0, 2, 0, 0, 0]);
    const stale = decodeFrame(encodeFrame(0x05, 1, payload));
    expect(stale.ok && decodeMessage(stale.frame)).toMatchObject({
      ok: true,
      message: { result: 'stale', configVersion: 9 },
    });
    payload[4] = 7;
    const bad = decodeFrame(encodeFrame(0x05, 1, payload));
    expect(bad.ok && decodeMessage(bad.frame)).toEqual({ ok: false, reason: 'invalid' });
  });

  describe('validation', () => {
    const base = () => ({
      probes: [
        { highC: 5, lowC: -2 as number | null, hysteresisC: 1, raiseDelayS: 600, clearDelayS: 60 },
      ],
      doorMaxOpenS: 300,
      powerLossDelayS: 30,
      faultDelayS: 120,
      telemetryIntervalS: 60,
    });
    const paths = (c: ReturnType<typeof base>) => validateDeviceConfig(c).map((i) => i.path);

    it('accepts a valid config', () => {
      expect(validateDeviceConfig(base())).toEqual([]);
      expect(DeviceConfigSchema.safeParse(base()).success).toBe(true);
    });

    it('checks every range', () => {
      const c = base();
      c.probes[0]!.highC = 126;
      c.probes[0]!.hysteresisC = 0;
      c.probes[0]!.raiseDelayS = 0;
      c.probes[0]!.clearDelayS = 43201;
      c.doorMaxOpenS = 7201;
      c.powerLossDelayS = 0;
      c.faultDelayS = 9;
      c.telemetryIntervalS = 4;
      expect(paths(c).sort()).toEqual(
        [
          'probes.0.highC',
          'probes.0.hysteresisC',
          'probes.0.raiseDelayS',
          'probes.0.clearDelayS',
          'doorMaxOpenS',
          'powerLossDelayS',
          'faultDelayS',
          'telemetryIntervalS',
        ].sort(),
      );
    });

    it('requires low below high minus twice the hysteresis', () => {
      const c = base();
      c.probes[0]!.lowC = 3;
      expect(validateDeviceConfig(c)).toMatchObject([
        { path: 'probes.0.lowC', code: 'low_vs_high' },
      ]);
      c.probes[0]!.lowC = 2.99;
      expect(validateDeviceConfig(c)).toEqual([]);
      c.probes[0]!.lowC = null;
      c.probes[0]!.highC = -5;
      expect(validateDeviceConfig(c)).toEqual([]);
    });

    it('rejects more than 2 decimals and reports zod paths', () => {
      const c = base();
      c.probes[0]!.highC = 5.001;
      expect(validateDeviceConfig(c)).toMatchObject([{ code: 'precision' }]);
      const r = DeviceConfigSchema.safeParse(c);
      expect(r.success).toBe(false);
      expect(!r.success && r.error.issues[0]!.path).toEqual(['probes', 0, 'highC']);
    });

    it('needs 1 to 4 probes', () => {
      expect(DeviceConfigSchema.safeParse({ ...base(), probes: [] }).success).toBe(false);
    });
  });
});
