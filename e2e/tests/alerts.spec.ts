import { randomUUID } from 'node:crypto';
import { expect, request, test, type APIRequestContext } from '@playwright/test';
import mqtt from 'mqtt';
import {
  AckLinkViewSchema,
  AlarmWithAckListSchema,
  AlarmWithAckSchema,
  DeviceSummarySchema,
  MSG_ALARM_EVENT,
  MSG_HELLO,
  ProvisionedDeviceSchema,
  deviceTopics,
  encodeFrame,
  type ProvisionedDevice,
} from '@sentinela/schemas';
import { anonymous, loginInBrowser, signedIn, siteIds, users } from '../support/accounts';
import { env } from '../support/env';

/**
 * Alerts through the real stack: device frames → worker opens an alarm → e-mails to the site's
 * recipients in Mailpit → acknowledgement by link and in the live dashboard.
 */
const CENTRO_RECIPIENTS = [
  'owner@fresh.example',
  'admin.centro@fresh.example',
  'ana@fresh.example',
  'bruno@fresh.example',
];
const OUTSIDERS = ['admin.fabrica@fresh.example', 'owner@polar.example', 'marcos@polar.example'];

interface MailSummary {
  ID: string;
  Subject: string;
  To: { Address: string }[];
}

let mailpit: APIRequestContext;
let platform: APIRequestContext;
let freshOwner: APIRequestContext;
let adminFabrica: APIRequestContext;
let polarOwner: APIRequestContext;
let centro = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  mailpit = await request.newContext();
  platform = await signedIn(users.platform);
  freshOwner = await signedIn(users.freshOwner);
  adminFabrica = await signedIn(users.adminFabrica);
  polarOwner = await signedIn(users.polarOwner);
  centro = (await siteIds(freshOwner))['Padaria Centro']!;
});

test.afterAll(async () => {
  for (const c of [mailpit, platform, freshOwner, adminFabrica, polarOwner]) await c.dispose();
});

async function mails(query: string): Promise<MailSummary[]> {
  const res = await mailpit.get(`${env.mailpitUrl}/api/v1/search`, {
    params: { query, limit: 500 },
  });
  return ((await res.json()) as { messages: MailSummary[] }).messages;
}

async function mailText(id: string): Promise<string> {
  const res = await mailpit.get(`${env.mailpitUrl}/api/v1/message/${id}`);
  return ((await res.json()) as { Text: string }).Text;
}

/** Provisions a device, claims it into Padaria Centro under a unique name. */
async function newCentroDevice(name: string): Promise<{ device: ProvisionedDevice; id: string }> {
  const prov = await platform.post('/api/platform/devices', {
    data: { probeCount: 1, hasDoor: true },
  });
  const device = ProvisionedDeviceSchema.parse(await prov.json());
  const claim = await freshOwner.post('/api/devices/claim', {
    data: { deviceId: device.deviceId, claimCode: device.claimCode, siteId: centro, name },
  });
  expect(claim.status()).toBe(201);
  return { device, id: DeviceSummarySchema.pick({ id: true }).parse(await claim.json()).id };
}

function alarmFrame(seq: number, bootId: number, eventId: number, kind: 1 | 2): Buffer {
  const p = new Uint8Array(24);
  const v = new DataView(p.buffer);
  v.setUint32(0, bootId, true);
  v.setUint32(4, eventId, true);
  v.setUint32(12, 300 + eventId, true);
  p[16] = 4; // DOOR_OPEN
  p[18] = kind;
  v.setInt16(20, 6, true); // minutes open
  v.setInt16(22, 5, true); // limit
  return Buffer.from(encodeFrame(MSG_ALARM_EVENT, seq, p));
}

function helloFrame(bootId: number): Buffer {
  const p = new Uint8Array(12);
  p.set([0, 1, 0, 1]);
  new DataView(p.buffer).setUint32(4, bootId, true);
  return Buffer.from(encodeFrame(MSG_HELLO, 0, p));
}

async function publishAs(device: ProvisionedDevice, frames: Buffer[]) {
  const client = await mqtt.connectAsync(env.mqttUrl, {
    username: device.deviceId,
    password: device.mqttPassword,
    connectTimeout: 5_000,
  });
  for (const f of frames)
    await client.publishAsync(deviceTopics(device.deviceId).up, f, { qos: 1 });
  await client.endAsync();
}

const bootId = (Date.now() & 0x7fffffff) | 1;
let mailDevice: ProvisionedDevice;
let mailDeviceName = '';

test('each recipient of the site gets exactly one opening and one closing e-mail', async () => {
  mailDeviceName = `Freezer e2e ${randomUUID().slice(0, 6)}`;
  mailDevice = (await newCentroDevice(mailDeviceName)).device;

  await publishAs(mailDevice, [helloFrame(bootId), alarmFrame(1, bootId, 1, 1)]);
  const subject = `Porta aberta — Padaria Centro / ${mailDeviceName}`;

  await expect
    .poll(async () => (await mails(`subject:"ALARME: ${subject}"`)).length, { timeout: 30_000 })
    .toBe(CENTRO_RECIPIENTS.length);
  await publishAs(mailDevice, [alarmFrame(2, bootId, 2, 2)]);
  await expect
    .poll(async () => (await mails(`subject:"NORMALIZADO: ${subject}"`)).length, {
      timeout: 30_000,
    })
    .toBe(CENTRO_RECIPIENTS.length);

  // Settle, then check there are no duplicates and nobody else was told.
  await new Promise((r) => setTimeout(r, 3_000));
  for (const kind of ['ALARME', 'NORMALIZADO']) {
    const got = await mails(`subject:"${kind}: ${subject}"`);
    const to = got.flatMap((m) => m.To.map((t) => t.Address)).sort();
    expect(to, kind).toEqual([...CENTRO_RECIPIENTS].sort());
  }
  for (const outsider of OUTSIDERS) {
    expect(await mails(`to:"${outsider}" subject:"${mailDeviceName}"`)).toEqual([]);
  }
});

test('an employee acknowledges from the e-mail link; the link works once and only by POST', async () => {
  // A fresh alarm so the employee's newest link is for an open one.
  await publishAs(mailDevice, [alarmFrame(3, bootId, 3, 1)]);
  const subject = `ALARME: Porta aberta — Padaria Centro / ${mailDeviceName}`;
  let token = '';
  await expect
    .poll(
      async () => {
        const msgs = await mails(`to:"ana@fresh.example" subject:"${subject}"`);
        if (msgs.length < 2) return '';
        const text = await mailText(msgs[0]!.ID); // newest first
        token = text.match(/\/ack\?token=([A-Za-z0-9_-]+)/)?.[1] ?? '';
        return token;
      },
      { timeout: 30_000 },
    )
    .not.toBe('');

  const anon = await anonymous();
  // GET only reads: twice, still unacknowledged.
  for (let i = 0; i < 2; i += 1) {
    const view = AckLinkViewSchema.parse(await (await anon.get(`/api/ack/${token}`)).json());
    expect(view.ack).toBeNull();
    expect(view.recipientName).toBe('Ana Souza');
  }
  const done = AckLinkViewSchema.parse(await (await anon.post(`/api/ack/${token}`)).json());
  expect(done.ack).toMatchObject({
    channel: 'EMAIL_LINK',
    byKind: 'employee',
    byName: 'Ana Souza',
  });
  // Single use, and garbage tokens look the same.
  expect((await anon.post(`/api/ack/${token}`)).status()).toBe(404);
  expect((await anon.get(`/api/ack/${token}`)).status()).toBe(404);
  expect((await anon.get(`/api/ack/${'x'.repeat(43)}`)).status()).toBe(404);
  await anon.dispose();

  // The dashboard shows who acknowledged.
  const open = AlarmWithAckListSchema.parse(
    await (await freshOwner.get(`/api/alarms?state=open&siteId=${centro}`)).json(),
  ).alarms.find((a) => a.deviceName === mailDeviceName);
  expect(open?.ack).toMatchObject({ channel: 'EMAIL_LINK', byName: 'Ana Souza' });
});

test('acknowledgement in the API is scoped like every other alarm route', async () => {
  const alarm = AlarmWithAckListSchema.parse(
    await (await freshOwner.get(`/api/alarms?state=open&siteId=${centro}`)).json(),
  ).alarms.find((a) => a.deviceName === mailDeviceName)!;
  expect((await polarOwner.post(`/api/alarms/${alarm.id}/ack`, { data: {} })).status()).toBe(404);
  expect((await adminFabrica.post(`/api/alarms/${alarm.id}/ack`, { data: {} })).status()).toBe(403);
  // A second acknowledgement keeps the first.
  const again = AlarmWithAckSchema.parse(
    await (await freshOwner.post(`/api/alarms/${alarm.id}/ack`, { data: { note: 'late' } })).json(),
  );
  expect(again.ack).toMatchObject({ channel: 'EMAIL_LINK', byName: 'Ana Souza' });
  // Close it so later tests start clean.
  await publishAs(mailDevice, [alarmFrame(4, bootId, 4, 2)]);
});

test('a new alarm appears live in the open dashboard and is acknowledged there', async ({
  page,
}) => {
  const name = `Expositor e2e ${randomUUID().slice(0, 6)}`;
  const { device } = await newCentroDevice(name);
  const boot = bootId + 7;

  await loginInBrowser(page, users.adminCentro);
  await page.goto(`/dashboard/sites/${centro}`);
  await expect(page.getByTestId('live-status')).toHaveAttribute('data-state', 'connected', {
    timeout: 15_000,
  });

  await publishAs(device, [helloFrame(boot), alarmFrame(1, boot, 1, 1)]);

  // No reload: the toast and the row arrive over the stream.
  await expect(page.getByTestId('alarm-toast')).toContainText(name, { timeout: 10_000 });
  const row = page.locator('[data-testid^="alarm-row-"]', { hasText: name });
  await expect(row).toBeVisible();
  const id = ((await row.getAttribute('data-testid')) ?? '').replace('alarm-row-', '');

  await page.getByTestId(`alarm-ack-button-${id}`).click();
  await page.getByTestId(`alarm-ack-note-${id}`).fill('Porta fechada pela equipe');
  await page.getByTestId(`alarm-ack-confirm-${id}`).click();
  await expect(page.getByTestId(`alarm-ack-info-${id}`)).toContainText('Carlos Centro');

  const alarm = AlarmWithAckSchema.parse(await (await freshOwner.get(`/api/alarms/${id}`)).json());
  expect(alarm.ack).toMatchObject({
    channel: 'DASHBOARD',
    byKind: 'user',
    note: 'Porta fechada pela equipe',
  });
  await publishAs(device, [alarmFrame(2, boot, 2, 2)]);
});

test('a stream open when the user signs out ends and never delivers a later alarm', async () => {
  test.setTimeout(150_000);
  const login = await signedIn(users.adminCentro);
  const cookie = (await login.storageState()).cookies.map((c) => `${c.name}=${c.value}`).join('; ');

  // Read the stream through the web proxy with plain fetch: Playwright's request API buffers.
  const controller = new AbortController();
  const response = await fetch(`${env.webUrl}/api/alarms/stream`, {
    headers: { cookie, accept: 'text/event-stream' },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  let received = '';
  let closed = false;
  const reading = (async () => {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }
    } catch {
      // aborted by the test at the very end
    }
    closed = true;
  })();
  await expect.poll(() => received, { timeout: 10_000 }).toContain(': connected');

  // Sign out with the same context (the session row is deleted).
  const out = await login.post('/api/auth/sign-out', { data: {} });
  expect(out.ok()).toBe(true);

  // The server re-checks the session at most every 30 s per connection: the stream must end.
  await expect.poll(() => closed, { timeout: 90_000, intervals: [1_000] }).toBe(true);
  expect(received).toContain('event: end');

  // An alarm raised afterwards never reaches that connection.
  const name = `Stream logout ${randomUUID().slice(0, 6)}`;
  const { device } = await newCentroDevice(name);
  const boot = bootId + 11;
  await publishAs(device, [helloFrame(boot), alarmFrame(1, boot, 1, 1)]);
  await expect
    .poll(
      async () =>
        AlarmWithAckListSchema.parse(
          await (await freshOwner.get(`/api/alarms?state=open&siteId=${centro}`)).json(),
        ).alarms.some((a) => a.deviceName === name),
      { timeout: 20_000 },
    )
    .toBe(true);
  expect(received).not.toContain(name);

  // And the old cookie cannot open a new stream.
  const again = await fetch(`${env.webUrl}/api/alarms/stream`, { headers: { cookie } });
  expect(again.status).toBe(401);
  await again.body?.cancel();

  controller.abort();
  await reading;
  await publishAs(device, [alarmFrame(2, boot, 2, 2)]);
  await login.dispose();
});

test('the simulator door scenario reached the Centro employees by e-mail', async () => {
  // The ingestion suite ran the seeded door-left-open scenario on sim-door-01 (Padaria Centro).
  const got = await mails(
    'to:"ana@fresh.example" subject:"Porta aberta — Padaria Centro / Câmara fria (porta)"',
  );
  expect(got.some((m) => m.Subject.includes('ALARME:'))).toBe(true);
  expect(
    await mails('to:"admin.fabrica@fresh.example" subject:"Padaria Centro / Câmara fria (porta)"'),
  ).toEqual([]);
});
