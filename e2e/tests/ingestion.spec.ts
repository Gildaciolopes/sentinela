import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type APIRequestContext } from '@playwright/test';
import mqtt from 'mqtt';
import {
  AlarmListSchema,
  DeviceListSchema,
  DeviceSummarySchema,
  MSG_ALARM_EVENT,
  MSG_HELLO,
  MSG_TELEMETRY,
  ProvisionedDeviceSchema,
  ReadingListSchema,
  deviceTopics,
  encodeFrame,
  type ProvisionedDevice,
} from '@sentinela/schemas';
import { signedIn, siteIds, users } from '../support/accounts';
import { env } from '../support/env';

/**
 * Ingestion through the real stack: device credentials on the broker → ingest worker → database
 * → API, with tenant isolation on every new route.
 */
const composeFile = fileURLToPath(new URL('../../infra/compose.yaml', import.meta.url));
const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
const SILENT_AFTER_S = Number(process.env.DEVICE_SILENT_AFTER_S ?? 15);

let platform: APIRequestContext;
let freshOwner: APIRequestContext;
let adminCentro: APIRequestContext;
let adminFabrica: APIRequestContext;
let polarOwner: APIRequestContext;
let fresh: Record<string, string>;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  platform = await signedIn(users.platform);
  freshOwner = await signedIn(users.freshOwner);
  adminCentro = await signedIn(users.adminCentro);
  adminFabrica = await signedIn(users.adminFabrica);
  polarOwner = await signedIn(users.polarOwner);
  fresh = await siteIds(freshOwner);
});

test.afterAll(async () => {
  for (const c of [platform, freshOwner, adminCentro, adminFabrica, polarOwner]) await c.dispose();
});

function u32(view: DataView, at: number, v: number) {
  view.setUint32(at, v >>> 0, true);
}

function helloPayload(bootId: number): Uint8Array {
  const p = new Uint8Array(12);
  const v = new DataView(p.buffer);
  p.set([0, 1, 0, 1]);
  u32(v, 4, bootId);
  return p;
}

function telemetryPayload(counter: number, tempCenti: number): Uint8Array {
  const p = new Uint8Array(26);
  const v = new DataView(p.buffer);
  u32(v, 0, counter);
  u32(v, 4, counter * 60);
  u32(v, 8, 0);
  p[12] = 1; // probe_count
  p[13] = 0; // door closed
  p[14] = 0; // mains
  p[15] = 0; // active alarms
  v.setUint16(16, 0, true);
  v.setInt16(18, tempCenti, true);
  for (const at of [20, 22, 24]) v.setInt16(at, -32768, true);
  return p;
}

function alarmPayload(bootId: number, eventId: number, kind: 1 | 2, value: number): Uint8Array {
  const p = new Uint8Array(24);
  const v = new DataView(p.buffer);
  u32(v, 0, bootId);
  u32(v, 4, eventId);
  u32(v, 8, 0);
  u32(v, 12, 1000 + eventId);
  p[16] = 1; // TEMP_HIGH
  p[17] = 0; // channel
  p[18] = kind;
  v.setInt16(20, value, true);
  v.setInt16(22, 800, true);
  return p;
}

async function connectDevice(device: ProvisionedDevice) {
  return mqtt.connectAsync(env.mqttUrl, {
    clientId: device.deviceId,
    username: device.deviceId,
    password: device.mqttPassword,
    connectTimeout: 5_000,
  });
}

let device: ProvisionedDevice;
let deviceDbId = '';
const bootId = (Date.now() & 0x7fffffff) | 1;

test('the platform provisions a device and returns its secrets once', async () => {
  const res = await platform.post('/api/platform/devices', {
    data: { probeCount: 1, hasDoor: false },
  });
  expect(res.status()).toBe(201);
  // The response holds one-time secrets: it must not be cached.
  expect(res.headers()['cache-control']).toBe('no-store');
  expect(res.headers()['pragma']).toBe('no-cache');
  device = ProvisionedDeviceSchema.parse(await res.json());
  // Tenant users cannot provision.
  expect(
    (
      await freshOwner.post('/api/platform/devices', { data: { probeCount: 1, hasDoor: false } })
    ).status(),
  ).toBe(403);
});

test('claiming checks the code, the scope and the tenant', async () => {
  const centro = fresh['Padaria Centro']!;
  const fabrica = fresh['Padaria Fábrica']!;
  const body = (claimCode: string, siteId: string) => ({
    data: { deviceId: device.deviceId, claimCode, siteId, name: 'Câmara fria e2e' },
  });
  expect(
    (await freshOwner.post('/api/devices/claim', body('WRONG-CODE-0000', centro))).status(),
  ).toBe(404);
  // An admin cannot claim into a site outside their scope.
  expect(
    (await adminCentro.post('/api/devices/claim', body(device.claimCode, fabrica))).status(),
  ).toBe(403);

  const ok = await adminCentro.post('/api/devices/claim', body(device.claimCode, centro));
  expect(ok.status()).toBe(201);
  deviceDbId = DeviceSummarySchema.pick({ id: true }).parse(await ok.json()).id;

  // Claimed by this tenant → 409; by another tenant it looks unknown → 404.
  expect(
    (await freshOwner.post('/api/devices/claim', body(device.claimCode, centro))).status(),
  ).toBe(409);
  const polarSite = Object.values(await siteIds(polarOwner))[0]!;
  expect(
    (await polarOwner.post('/api/devices/claim', body(device.claimCode, polarSite))).status(),
  ).toBe(404);
});

test('frames from the device become readings and alarms of its tenant only', async () => {
  const topics = deviceTopics(device.deviceId);
  const client = await connectDevice(device);
  const acks: Uint8Array[] = [];
  client.on('message', (_t, payload) => acks.push(new Uint8Array(payload)));
  await client.subscribeAsync(topics.down, { qos: 1 });

  let seq = 0;
  const send = (type: number, payload: Uint8Array) =>
    client.publishAsync(topics.up, Buffer.from(encodeFrame(type, seq++ & 0xff, payload)), {
      qos: 1,
    });
  await send(MSG_HELLO, helloPayload(bootId));
  await send(MSG_TELEMETRY, telemetryPayload(1, 420));
  await send(MSG_TELEMETRY, telemetryPayload(1, 420)); // duplicate counter: stored once
  await send(MSG_ALARM_EVENT, alarmPayload(bootId, 1, 1, 912));
  await send(MSG_ALARM_EVENT, alarmPayload(bootId, 1, 1, 912)); // duplicate event: stored once
  await send(MSG_TELEMETRY, telemetryPayload(2, 935));

  // Every alarm frame is acknowledged, duplicates included.
  await expect.poll(() => acks.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);

  await expect
    .poll(
      async () => {
        const res = await adminCentro.get(`/api/devices/${deviceDbId}/readings`);
        return ReadingListSchema.parse(await res.json()).readings.length;
      },
      { timeout: 10_000 },
    )
    .toBe(2);

  const open = AlarmListSchema.parse(
    await (
      await adminCentro.get(`/api/alarms?state=open&siteId=${fresh['Padaria Centro']}`)
    ).json(),
  ).alarms.filter((a) => a.deviceId === deviceDbId);
  expect(open.map((a) => [a.code, a.state, a.threshold])).toEqual([['TEMP_HIGH', 'OPEN', 8]]);

  // Clear closes it.
  await send(MSG_ALARM_EVENT, alarmPayload(bootId, 2, 2, 690));
  await expect
    .poll(
      async () => {
        const res = await adminCentro.get(`/api/alarms/${open[0]!.id}`);
        return ((await res.json()) as { state: string }).state;
      },
      { timeout: 10_000 },
    )
    .toBe('CLOSED');

  const summary = DeviceSummarySchema.parse(
    await (await adminCentro.get(`/api/devices/${deviceDbId}`)).json(),
  );
  expect(summary.online).toBe(true);
  expect(summary.fwVersion).toBe('0.1.0');
  expect(summary.lastReading?.tempsC[0]).toBeCloseTo(9.35);
  await client.endAsync();
});

test('devices, readings and alarms are isolated by tenant and site', async () => {
  // Another tenant: not found.
  expect((await polarOwner.get(`/api/devices/${deviceDbId}`)).status()).toBe(404);
  expect((await polarOwner.get(`/api/devices/${deviceDbId}/readings`)).status()).toBe(404);
  expect(
    (await polarOwner.patch(`/api/devices/${deviceDbId}`, { data: { name: 'x' } })).status(),
  ).toBe(404);
  const polarAlarms = AlarmListSchema.parse(
    await (await polarOwner.get('/api/alarms')).json(),
  ).alarms;
  expect(polarAlarms.some((a) => a.deviceId === deviceDbId)).toBe(false);
  const polarDevices = DeviceListSchema.parse(
    await (await polarOwner.get('/api/devices')).json(),
  ).devices;
  expect(polarDevices.some((d) => d.id === deviceDbId)).toBe(false);

  // Same tenant, site out of scope: forbidden.
  expect((await adminFabrica.get(`/api/devices/${deviceDbId}`)).status()).toBe(403);
  expect((await adminFabrica.get(`/api/devices/${deviceDbId}/readings`)).status()).toBe(403);
  const fabricaAlarms = AlarmListSchema.parse(
    await (await adminFabrica.get('/api/alarms')).json(),
  ).alarms;
  expect(fabricaAlarms.some((a) => a.deviceId === deviceDbId)).toBe(false);
  expect((await adminFabrica.get(`/api/alarms?siteId=${fresh['Padaria Centro']}`)).status()).toBe(
    403,
  );

  // The platform role reads no tenant devices.
  expect((await platform.get('/api/devices')).status()).toBe(403);

  // The owner sees it, and the site detail lists it.
  const site = (await (await freshOwner.get(`/api/sites/${fresh['Padaria Centro']}`)).json()) as {
    devices: { id: string }[];
  };
  expect(site.devices.some((d) => d.id === deviceDbId)).toBe(true);
});

test('a silent device raises DEVICE_SILENT and the next message closes it', async () => {
  test.setTimeout((SILENT_AFTER_S + 60) * 1000);
  const silentOpen = async () =>
    AlarmListSchema.parse(
      await (await freshOwner.get('/api/alarms?state=open')).json(),
    ).alarms.some((a) => a.deviceId === deviceDbId && a.code === 'DEVICE_SILENT');
  await expect
    .poll(silentOpen, { timeout: (SILENT_AFTER_S + 40) * 1000, intervals: [2_000] })
    .toBe(true);

  const client = await connectDevice(device);
  await client.publishAsync(
    deviceTopics(device.deviceId).up,
    Buffer.from(encodeFrame(MSG_TELEMETRY, 50, telemetryPayload(3, 400))),
    { qos: 1 },
  );
  await expect.poll(silentOpen, { timeout: 10_000 }).toBe(false);
  await client.endAsync();
});

test('the door-left-open scenario of a seeded device ends as a closed DOOR_OPEN alarm', async () => {
  test.setTimeout(120_000);
  const before = AlarmListSchema.parse(
    await (await freshOwner.get('/api/alarms?state=closed&limit=500')).json(),
  ).alarms.filter((a) => a.code === 'DOOR_OPEN').length;

  const args = [
    'compose',
    ...(existsSync(envFile) ? ['--env-file', envFile] : []),
    '-f',
    composeFile,
    '--profile',
    'sim',
    'run',
    '--rm',
    // Never (re)create the broker or other services from here: the stack is already up.
    '--no-deps',
    'simulator',
    '--scenario',
    '/scenarios/door-left-open.scn',
    '--broker',
    'mqtt://mosquitto:1883',
    '--speed',
    '60',
  ];
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('exit', (c) => resolve(c ?? -1));
  });
  expect(code).toBe(0);

  await expect
    .poll(
      async () =>
        AlarmListSchema.parse(
          await (await freshOwner.get('/api/alarms?state=closed&limit=500')).json(),
        ).alarms.filter((a) => a.code === 'DOOR_OPEN').length,
      { timeout: 10_000 },
    )
    .toBe(before + 1);
  // Seeded sim-door-01 lives in Padaria Centro: the Fábrica admin never sees it.
  const fabrica = AlarmListSchema.parse(
    await (await adminFabrica.get('/api/alarms?limit=500')).json(),
  );
  expect(fabrica.alarms.some((a) => a.code === 'DOOR_OPEN')).toBe(false);
});
