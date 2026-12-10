import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import mqtt from 'mqtt';
import {
  decodeFrame,
  decodeMessage,
  deviceTopics,
  encodeAck,
  type AlarmEvent,
  type DeviceMessage,
} from '@sentinela/schemas';
import { env } from '../support/env';

const composeFile = fileURLToPath(new URL('../../infra/compose.yaml', import.meta.url));
const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
const DEVICE_ID = 'sim-door-01';

/** Runs one scenario in the simulator container and resolves with its exit code. */
function runScenario(scenario: string, speed: number): Promise<number> {
  const args = [
    'compose',
    ...(existsSync(envFile) ? ['--env-file', envFile] : []),
    '-f',
    composeFile,
    '--profile',
    'sim',
    'run',
    '--rm',
    'simulator',
    '--scenario',
    `/scenarios/${scenario}`,
    '--broker',
    'mqtt://mosquitto:1883',
    '--speed',
    String(speed),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? -1));
  });
}

test('the simulator publishes a door-left-open scenario that the server can decode and acknowledge', async () => {
  test.setTimeout(120_000);
  const topics = deviceTopics(DEVICE_ID);
  const client = await mqtt.connectAsync(env.mqttUrl, { connectTimeout: 5_000 });
  const messages: DeviceMessage[] = [];
  const statuses: string[] = [];
  const stored = new Map<string, AlarmEvent>();
  let duplicates = 0;
  let ackSeq = 0;

  client.on('message', (topic, payload) => {
    if (topic === topics.status) {
      statuses.push(payload.toString());
      return;
    }
    if (topic !== topics.up) return;
    const frame = decodeFrame(new Uint8Array(payload));
    expect(frame.ok, 'every frame on the up topic is valid').toBe(true);
    if (!frame.ok) return;
    const decoded = decodeMessage(frame.frame);
    expect(decoded.ok, 'every frame decodes to a device message').toBe(true);
    if (!decoded.ok) return;
    const message = decoded.message;
    messages.push(message);
    if (message.type === 'alarm_event') {
      // Play the server: store once per (boot, event), acknowledge every copy.
      const key = `${message.bootId}:${message.eventId}`;
      if (stored.has(key)) duplicates += 1;
      else stored.set(key, message);
      const ack = encodeAck({ bootId: message.bootId, eventId: message.eventId }, ackSeq++ & 0xff);
      void client.publishAsync(topics.down, Buffer.from(ack), { qos: 1 });
    }
  });

  try {
    // Clear a retained status left by an earlier run, so 'online'/'offline' below come from this one.
    await client.publishAsync(topics.status, '', { qos: 1, retain: true });
    await client.subscribeAsync([topics.up, topics.status], { qos: 1 });
    // 720 simulated seconds at 60x: about 12 s of wall time.
    const exitCode = await runScenario('door-left-open.scn', 60);
    expect(exitCode).toBe(0);

    const hello = messages.find((m) => m.type === 'hello');
    expect(hello, 'HELLO after connecting').toBeDefined();
    expect(messages.filter((m) => m.type === 'telemetry').length).toBeGreaterThan(5);

    const events = [...stored.values()].sort((a, b) => a.eventId - b.eventId);
    expect(events.map((e) => [e.code, e.kind])).toEqual([
      ['DOOR_OPEN', 'raise'],
      ['DOOR_OPEN', 'clear'],
    ]);
    const [raise, clear] = events;
    // Scenario: door opens at 60 s, limit 5 min, closed at 600 s (5 s sampling).
    expect(raise!.uptimeS).toBeGreaterThanOrEqual(355);
    expect(raise!.uptimeS).toBeLessThanOrEqual(370);
    expect(raise!.threshold).toBe(5);
    expect(clear!.uptimeS).toBeGreaterThanOrEqual(595);
    expect(clear!.uptimeS).toBeLessThanOrEqual(610);
    expect(raise!.bootId).toBe(hello?.type === 'hello' ? hello.bootId : -1);

    // At 60x the 5 s retry is ~83 ms of wall time, so a copy may cross its ACK; the server side
    // must store each event once whatever arrives.
    expect(duplicates).toBeLessThanOrEqual(events.length * 2);
    // This run went online, then published 'offline' when the scenario ended.
    await expect.poll(() => statuses.filter((x) => x !== '')).toEqual(['online', 'offline']);
  } finally {
    await client.endAsync();
  }
});
