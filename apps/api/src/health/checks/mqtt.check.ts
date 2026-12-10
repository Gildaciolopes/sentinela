import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import mqtt from 'mqtt';
import { CONFIG, type Config } from '../../config.js';
import type { HealthCheck } from './health-check.js';

@Injectable()
export class MqttCheck implements HealthCheck, OnModuleDestroy {
  readonly name = 'mqtt';
  private readonly client: mqtt.MqttClient;
  private readonly topic: string;

  constructor(@Inject(CONFIG) config: Config) {
    const instanceId = randomUUID();
    this.topic = `sentinela/health/${instanceId}`;
    // One long-lived client; the library reconnects on its own while the broker is down.
    this.client = mqtt.connect(config.mqttUrl, {
      clientId: `sentinela-api-${instanceId}`,
      username: config.mqttHealthUsername,
      password: config.mqttHealthPassword,
      reconnectPeriod: 2000,
      connectTimeout: 1500,
      // Detect a dead broker within seconds instead of the 60 s default.
      keepalive: 5,
    });
    this.client.on('error', () => undefined);
  }

  async run(): Promise<void> {
    if (!this.client.connected) {
      throw new Error('MQTT broker not connected');
    }
    // QoS 1 resolves on PUBACK, so this measures a real broker round trip.
    await this.client.publishAsync(this.topic, '1', { qos: 1 });
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.endAsync(true);
  }
}
