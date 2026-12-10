import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import mqtt, { type MqttClient } from 'mqtt';
import nodemailer from 'nodemailer';
import { SystemStatusSchema } from '@sentinela/schemas';
import { env, otherSimDevice, simDevice } from '../support/env';

test('API status reports every dependency up', async ({ request }) => {
  const res = await request.get(`${env.apiUrl}/health`);
  expect(res.status()).toBe(200);
  const status = SystemStatusSchema.parse(await res.json());
  expect(status.status).toBe('ok');
  expect(status.services.map((s) => [s.name, s.state])).toEqual([
    ['postgres', 'up'],
    ['redis', 'up'],
    ['mqtt', 'up'],
  ]);
});

const upTopic = (deviceId: string) => `sentinela/v1/d/${deviceId}/up`;
const downTopic = (deviceId: string) => `sentinela/v1/d/${deviceId}/down`;

function connectObserver(): Promise<MqttClient> {
  return mqtt.connectAsync(env.mqttUrl, {
    ...env.mqttObserver,
    connectTimeout: 5_000,
    reconnectPeriod: 0,
  });
}

function connectDevice(deviceId = simDevice.deviceId, protocolVersion: 4 | 5 = 4) {
  return mqtt.connectAsync(env.mqttUrl, {
    username: deviceId,
    password: simDevice.password,
    clientId: `e2e-${deviceId}-${randomUUID()}`,
    protocolVersion,
    connectTimeout: 5_000,
    reconnectPeriod: 0,
  });
}

/** Resolves with the next message on the topic, or null after the window. */
function nextMessage(client: MqttClient, topic: string, ms: number): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    client.on('message', (t, msg) => {
      if (t !== topic) return;
      clearTimeout(timer);
      resolve(msg.toString());
    });
  });
}

test('a device publishes to its own up topic and the observer receives it', async () => {
  const topic = upTopic(simDevice.deviceId);
  const payload = JSON.stringify({ probe: randomUUID() });
  const observer = await connectObserver();
  const device = await connectDevice();
  try {
    const received = nextMessage(observer, topic, 5_000);
    await observer.subscribeAsync(topic, { qos: 1 });
    await device.publishAsync(topic, payload, { qos: 1 });
    expect(await received).toBe(payload);
  } finally {
    await device.endAsync();
    await observer.endAsync();
  }
});

test("a device cannot take over another account's client id", async () => {
  // The broker uses the username as the client id (use_username_as_clientid), so the client id a
  // device asks for is ignored. Without that, a device connecting as `sentinela-observer` (or the
  // ingest worker's id) would disconnect the real client.
  const observer = await connectObserver();
  let observerClosed = false;
  observer.on('close', () => (observerClosed = true));
  const device = await mqtt.connectAsync(env.mqttUrl, {
    username: simDevice.deviceId,
    password: simDevice.password,
    clientId: env.mqttObserver.username,
    connectTimeout: 5_000,
    reconnectPeriod: 0,
  });
  const other = await mqtt.connectAsync(env.mqttUrl, {
    username: otherSimDevice,
    password: simDevice.password,
    clientId: 'sentinela-ingest',
    connectTimeout: 5_000,
    reconnectPeriod: 0,
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(observerClosed, 'the observer stayed connected').toBe(false);
    // The observer still works: it receives what the device publishes on its own topic.
    const topic = upTopic(simDevice.deviceId);
    const received = nextMessage(observer, topic, 5_000);
    await observer.subscribeAsync(topic, { qos: 1 });
    await device.publishAsync(topic, 'still-here', { qos: 1 });
    expect(await received).toBe('still-here');
  } finally {
    await other.endAsync();
    await device.endAsync();
    await observer.endAsync();
  }
});

test('the broker refuses anonymous clients', async () => {
  await expect(
    mqtt.connectAsync(env.mqttUrl, { connectTimeout: 5_000, reconnectPeriod: 0 }),
  ).rejects.toThrow(/not authori[sz]ed/i);
});

test('the broker refuses a wrong device password', async () => {
  await expect(
    mqtt.connectAsync(env.mqttUrl, {
      username: simDevice.deviceId,
      password: 'wrong-password',
      connectTimeout: 5_000,
      reconnectPeriod: 0,
    }),
  ).rejects.toThrow(/not authori[sz]ed|bad user name/i);
});

test("a device cannot publish to another device's up topic", async () => {
  const topic = upTopic(otherSimDevice);
  const observer = await connectObserver();
  const device = await connectDevice(simDevice.deviceId, 5);
  try {
    const received = nextMessage(observer, topic, 2_000);
    await observer.subscribeAsync(topic, { qos: 1 });
    // MQTT 5 brokers answer a refused QoS 1 publish with PUBACK reason 0x87 (not authorized);
    // mqtt.js surfaces it as a rejection. Either way nothing may reach the observer.
    await device.publishAsync(topic, 'forged', { qos: 1 }).then(
      () => undefined,
      (error: { code?: number }) => expect(error.code).toBe(0x87),
    );
    expect(await received).toBeNull();
  } finally {
    await device.endAsync();
    await observer.endAsync();
  }
});

test("a device cannot subscribe to another device's down topic", async () => {
  const device = await connectDevice();
  try {
    const own = await device.subscribeAsync(downTopic(simDevice.deviceId), { qos: 1 });
    expect(own[0]!.qos, 'own down topic is granted').toBeLessThanOrEqual(1);
    // mqtt.js rejects a SUBACK failure code (0x80, or 0x87 on MQTT 5).
    await expect(device.subscribeAsync(downTopic(otherSimDevice), { qos: 1 })).rejects.toThrow(
      /subscribe error/i,
    );
    await expect(device.subscribeAsync('sentinela/v1/d/+/down', { qos: 1 })).rejects.toThrow(
      /subscribe error/i,
    );
  } finally {
    await device.endAsync();
  }
});

test('SMTP mail reaches the Mailpit inbox', async ({ request }) => {
  const subject = `Sentinela e2e ${randomUUID()}`;
  const transport = nodemailer.createTransport({
    host: env.smtpHost,
    port: env.smtpPort,
    secure: false,
  });
  await transport.sendMail({
    from: 'sentinela@localhost',
    to: 'owner@example.test',
    subject,
    text: 'Stack check',
  });

  await expect
    .poll(
      async () => {
        const res = await request.get(`${env.mailpitUrl}/api/v1/search`, {
          params: { query: `subject:"${subject}"` },
        });
        const body = (await res.json()) as { messages_count: number };
        return body.messages_count;
      },
      { timeout: 10_000 },
    )
    .toBe(1);
});

test('web app is served', async ({ request }) => {
  const res = await request.get('/');
  expect(res.status()).toBe(200);
});
