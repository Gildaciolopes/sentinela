import { expect, type APIRequestContext } from '@playwright/test';
import mqtt from 'mqtt';
import {
  DeviceSummarySchema,
  MSG_ALARM_EVENT,
  MSG_HELLO,
  MSG_TELEMETRY,
  ProvisionedDeviceSchema,
  deviceTopics,
  encodeFrame,
  type ProvisionedDevice,
} from '@sentinela/schemas';
import { env } from './env';

/** Device-side helpers: provision + claim a device, build wire frames, publish them over MQTT. */

/** Provisions a device (platform) and claims it into `siteId` under `name` (owner). */
export async function provisionAndClaim(
  platform: APIRequestContext,
  owner: APIRequestContext,
  siteId: string,
  name: string,
  options: { probeCount?: number; hasDoor?: boolean } = {},
): Promise<{ device: ProvisionedDevice; id: string }> {
  const prov = await platform.post('/api/platform/devices', {
    data: { probeCount: options.probeCount ?? 1, hasDoor: options.hasDoor ?? true },
  });
  expect(prov.status()).toBe(201);
  const device = ProvisionedDeviceSchema.parse(await prov.json());
  const claim = await owner.post('/api/devices/claim', {
    data: { deviceId: device.deviceId, claimCode: device.claimCode, siteId, name },
  });
  expect(claim.status()).toBe(201);
  return { device, id: DeviceSummarySchema.pick({ id: true }).parse(await claim.json()).id };
}

export function helloFrame(bootId: number): Buffer {
  const p = new Uint8Array(12);
  p.set([0, 1, 0, 1]);
  new DataView(p.buffer).setUint32(4, bootId, true);
  return Buffer.from(encodeFrame(MSG_HELLO, 0, p));
}

/** One telemetry frame: probe 1 in hundredths of a degree (420 = 4.2 °C), door closed, mains. */
export function telemetryFrame(seq: number, counter: number, tempCenti: number): Buffer {
  const p = new Uint8Array(26);
  const v = new DataView(p.buffer);
  v.setUint32(0, counter >>> 0, true);
  v.setUint32(4, (counter * 60) >>> 0, true);
  p[12] = 1; // probe_count
  p[13] = 0; // door closed
  p[14] = 0; // mains
  v.setInt16(18, tempCenti, true);
  for (const at of [20, 22, 24]) v.setInt16(at, -32768, true);
  return Buffer.from(encodeFrame(MSG_TELEMETRY, seq, p));
}

/** TEMP_HIGH raise (kind 1) or clear (kind 2) on probe 1; `valueCenti` in hundredths of a degree. */
export function tempAlarmFrame(
  seq: number,
  bootId: number,
  eventId: number,
  kind: 1 | 2,
  valueCenti: number,
): Buffer {
  const p = new Uint8Array(24);
  const v = new DataView(p.buffer);
  v.setUint32(0, bootId >>> 0, true);
  v.setUint32(4, eventId, true);
  v.setUint32(12, 1000 + eventId, true);
  p[16] = 1; // TEMP_HIGH
  p[17] = 0; // channel
  p[18] = kind;
  v.setInt16(20, valueCenti, true);
  v.setInt16(22, 800, true); // limit 8.0 °C
  return Buffer.from(encodeFrame(MSG_ALARM_EVENT, seq, p));
}

export async function publishAs(device: ProvisionedDevice, frames: Buffer[]): Promise<void> {
  const client = await mqtt.connectAsync(env.mqttUrl, {
    username: device.deviceId,
    password: device.mqttPassword,
    connectTimeout: 5_000,
  });
  for (const f of frames) {
    await client.publishAsync(deviceTopics(device.deviceId).up, f, { qos: 1 });
  }
  await client.endAsync();
}
