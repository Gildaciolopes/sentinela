import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import mqtt from 'mqtt';
import nodemailer from 'nodemailer';
import { SystemStatusSchema } from '@sentinela/schemas';
import { env } from '../support/env';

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

test('MQTT broker delivers a published message back to a subscriber', async () => {
  const topic = `sentinela/e2e/${randomUUID()}`;
  const payload = JSON.stringify({ probe: randomUUID() });
  const client = await mqtt.connectAsync(env.mqttUrl, { connectTimeout: 5_000 });
  try {
    const received = new Promise<string>((resolve) => {
      client.on('message', (t, msg) => {
        if (t === topic) resolve(msg.toString());
      });
    });
    await client.subscribeAsync(topic, { qos: 1 });
    await client.publishAsync(topic, payload, { qos: 1 });
    await expect(
      Promise.race([
        received,
        new Promise((_, reject) => setTimeout(() => reject(new Error('no message')), 5_000)),
      ]),
    ).resolves.toBe(payload);
  } finally {
    await client.endAsync();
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
