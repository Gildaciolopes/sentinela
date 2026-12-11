import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type APIRequestContext } from '@playwright/test';
import {
  AlarmWithAckListSchema,
  DiagnosisViewSchema,
  MSG_ANOMALY_EVENT,
  QuestionSchema,
  encodeFrame,
  type ProvisionedDevice,
} from '@sentinela/schemas';
import { signedIn, siteIds, users } from '../support/accounts';
import { assertFixtureMode } from '../support/ai-mode';
import { helloFrame, provisionAndClaim, publishAs } from '../support/devices';

/**
 * AI diagnosis and questions through the real stack with the worker in AI_MODE=fixture: no call
 * to the model API happens (the worker replays apps/api/test/fixtures/ai). An ANOMALY alarm gets a
 * diagnosis within 30 s without delaying its alarm, a question is answered, and everything is
 * tenant-scoped.
 */
const name = `Freezer ai ${randomUUID().slice(0, 6)}`;
const bootId = (Date.now() & 0x7fffffff) | 1;

let platform: APIRequestContext;
let freshOwner: APIRequestContext;
let polarOwner: APIRequestContext;
let device: ProvisionedDevice;
let deviceId = '';
let alarmId = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await assertFixtureMode(); // never reach the paid API from the suite
  platform = await signedIn(users.platform);
  freshOwner = await signedIn(users.freshOwner);
  polarOwner = await signedIn(users.polarOwner);
  const centro = (await siteIds(freshOwner))['Padaria Centro']!;
  const made = await provisionAndClaim(platform, freshOwner, centro, name);
  device = made.device;
  deviceId = made.id;
});

test.afterAll(async () => {
  for (const c of [platform, freshOwner, polarOwner]) await c.dispose();
});

/** ANOMALY_EVENT on the vibration channel (1): score 7.40 against a limit of 4.00. */
function anomalyFrame(seq: number, eventId: number, kind: 1 | 2): Buffer {
  const p = new Uint8Array(24);
  const v = new DataView(p.buffer);
  v.setUint32(0, bootId >>> 0, true);
  v.setUint32(4, eventId, true);
  v.setUint32(12, 2000 + eventId, true);
  p[16] = 1; // vibration
  p[17] = kind;
  v.setUint16(18, 740, true);
  v.setUint16(20, 400, true);
  p[22] = 0xff; // no dominant band
  return Buffer.from(encodeFrame(MSG_ANOMALY_EVENT, seq, p));
}

test('an ANOMALY alarm gets a diagnosis within 30 s, shown in the alarm detail', async () => {
  await publishAs(device, [helloFrame(bootId), anomalyFrame(1, 1, 1)]);

  // The alarm itself is there at once: it never waits for the AI.
  await expect
    .poll(
      async () => {
        const res = await freshOwner.get(`/api/alarms?state=open&deviceId=${deviceId}`);
        const alarm = AlarmWithAckListSchema.parse(await res.json()).alarms.find(
          (a) => a.code === 'ANOMALY',
        );
        alarmId = alarm?.id ?? '';
        return alarmId;
      },
      { timeout: 15_000 },
    )
    .not.toBe('');

  let body: { diagnosis?: unknown } = {};
  await expect
    .poll(
      async () => {
        body = (await (await freshOwner.get(`/api/alarms/${alarmId}`)).json()) as typeof body;
        return body.diagnosis ?? null;
      },
      { timeout: 30_000 },
    )
    .not.toBeNull();

  const diagnosis = DiagnosisViewSchema.parse(body.diagnosis);
  expect(diagnosis.status).toBe('ok');
  if (diagnosis.status === 'ok') {
    // The worker replays the recorded fixture, so the alarm shows exactly its response.
    const fixture = JSON.parse(
      readFileSync(
        new URL('../../apps/api/test/fixtures/ai/diagnosis-anomaly-bearing.json', import.meta.url),
        'utf8',
      ),
    ) as { response: { causeCategory: string; urgency: string } };
    expect(diagnosis.causeCategory).toBe(fixture.response.causeCategory);
    expect(diagnosis.urgency).toBe(fixture.response.urgency);
    expect(diagnosis.confidence).toBeGreaterThan(0);
    expect(diagnosis.confidence).toBeLessThanOrEqual(1);
    expect(diagnosis.recommendedAction.length).toBeGreaterThan(10);
  }
});

test('the diagnosis of another tenant is not reachable', async () => {
  expect((await polarOwner.get(`/api/alarms/${alarmId}`)).status()).toBe(404);
});

test('a question about the machine is answered, and only its owner side can read it', async () => {
  const ask = await freshOwner.post(`/api/devices/${deviceId}/questions`, {
    data: { question: 'A temperatura está normal esta semana?' },
  });
  expect(ask.status()).toBe(202);
  const { id } = (await ask.json()) as { id: string };

  await expect
    .poll(
      async () =>
        QuestionSchema.parse(await (await freshOwner.get(`/api/questions/${id}`)).json()).status,
      { timeout: 30_000 },
    )
    .toBe('answered');
  const q = QuestionSchema.parse(await (await freshOwner.get(`/api/questions/${id}`)).json());
  expect(q.answer?.answer.length).toBeGreaterThan(10);
  expect(q.answer?.usedData.length).toBeGreaterThan(0);

  // Other tenant: 404 on reading and on asking.
  expect((await polarOwner.get(`/api/questions/${id}`)).status()).toBe(404);
  expect(
    (
      await polarOwner.post(`/api/devices/${deviceId}/questions`, {
        data: { question: 'Posso ver o equipamento deles?' },
      })
    ).status(),
  ).toBe(404);
});

test('a question needs a real question', async () => {
  const res = await freshOwner.post(`/api/devices/${deviceId}/questions`, {
    data: { question: 'oi' },
  });
  expect(res.status()).toBe(422);
});

test('the platform sees AI usage per tenant without any content', async () => {
  const month = new Date().toISOString().slice(0, 7);
  const res = await platform.get(`/api/platform/ai-usage?month=${month}`);
  expect(res.status()).toBe(200);
  const { rows, byModel, escalations } = (await res.json()) as {
    rows: { task: string; calls: number }[];
    byModel: { model: string; calls: number }[];
    escalations: number;
  };
  expect(rows.some((r) => r.task === 'diagnosis' && r.calls >= 1)).toBe(true);
  expect(byModel.reduce((n, m) => n + m.calls, 0)).toBeGreaterThanOrEqual(1);
  expect(escalations).toBeGreaterThanOrEqual(0);
  expect((await freshOwner.get(`/api/platform/ai-usage?month=${month}`)).status()).toBe(403);
});
