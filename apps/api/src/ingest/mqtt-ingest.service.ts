import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { deviceTopics, parseDeviceTopic } from '@sentinela/schemas';
import mqtt from 'mqtt';
import { CONFIG, type WorkerConfig } from '../config.js';
import { BullConfigJobs } from '../devices/config-jobs.js';
import { BoundedQueue } from './bounded-queue.js';
import { ConfigSender } from './config-sender.js';
import { IngestHandler } from './ingest-handler.js';
import { PrismaConfigStore } from './prisma-config-store.js';
import { PrismaIngestStore } from './prisma-ingest-store.js';

const UP = 'sentinela/v1/d/+/up';
const STATUS = 'sentinela/v1/d/+/status';
const METRICS_EVERY_MS = 60_000;

/**
 * The worker's MQTT side. Connects as the ingest account with a persistent session (clean: false,
 * the broker uses the username as client id) so QoS 1 messages published while the worker is down are delivered when it is
 * back. Messages are processed strictly one at a time: events of a device apply in arrival order.
 */
@Injectable()
export class MqttIngestService implements OnApplicationBootstrap {
  private readonly logger = new Logger('Ingest');
  private client?: mqtt.MqttClient;
  private handler!: IngestHandler;
  private queue!: BoundedQueue<{ topic: string; payload: Buffer }>;
  private metrics?: NodeJS.Timeout;
  /** Sends the desired configuration; used by the handler (on HELLO) and the config scheduler. */
  readonly configSender: ConfigSender;

  constructor(
    @Inject(CONFIG) private readonly config: WorkerConfig,
    @Inject(PrismaIngestStore) private readonly store: PrismaIngestStore,
    @Inject(PrismaConfigStore) configStore: PrismaConfigStore,
    @Inject(BullConfigJobs) jobs: BullConfigJobs,
  ) {
    this.configSender = new ConfigSender(
      configStore,
      (deviceId, frame) => this.publishDown(deviceId, frame),
      jobs,
      this.logger,
    );
  }

  /** One server frame to a device's `down` topic, QoS 1. */
  private publishDown(deviceId: string, frame: Uint8Array): Promise<void> {
    if (!this.client) return Promise.reject(new Error('mqtt client not started'));
    return this.client
      .publishAsync(deviceTopics(deviceId).down, Buffer.from(frame), { qos: 1 })
      .then(() => undefined);
  }

  onApplicationBootstrap(): void {
    this.queue = new BoundedQueue(this.config.queueLimit, ({ topic, payload }) =>
      this.process(topic, payload),
    );
    // The broker sets the client id to the username (use_username_as_clientid), so this one
    // account is one connection: the worker is a single instance for now.
    const client = mqtt.connect(this.config.mqttUrl, {
      clientId: this.config.mqttUsername,
      username: this.config.mqttUsername,
      password: this.config.mqttPassword,
      clean: false,
      reconnectPeriod: 2000,
      connectTimeout: 5000,
      keepalive: 15,
    });
    this.client = client;
    this.handler = new IngestHandler(
      this.store,
      (deviceId, frame) => this.publishDown(deviceId, frame),
      this.logger,
      this.configSender,
    );

    client.on('connect', () => {
      this.logger.log('connected to the broker');
      client.subscribe([UP, STATUS], { qos: 1 }, (error, granted) => {
        if (error) this.logger.error(`subscribe failed: ${error.message}`);
        else if (granted?.some((g) => g.qos === 128)) {
          this.logger.error('subscription refused by the broker ACL');
        }
      });
    });
    client.on('error', (error) => this.logger.error(`mqtt error: ${error.message}`));
    client.on('close', () => this.logger.warn('broker connection closed'));
    client.on('message', (topic, payload) => {
      if (!this.queue.push({ topic, payload })) {
        this.handler.counters.dropped_overflow++;
      }
    });

    this.metrics = setInterval(() => this.logMetrics(), METRICS_EVERY_MS);
    this.metrics.unref();
  }

  private async process(topic: string, payload: Buffer): Promise<void> {
    const parsed = parseDeviceTopic(topic);
    if (!parsed || parsed.channel === 'down') return;
    try {
      if (parsed.channel === 'up') await this.handler.handleUp(parsed.deviceId, payload);
      else await this.handler.handleStatus(parsed.deviceId, payload);
    } catch (error) {
      // Never crash on one message; log the reason only (no payload, no credentials).
      this.handler.counters.errors++;
      this.logger.error(
        `processing ${parsed.channel} of ${parsed.deviceId} failed: ${error instanceof Error ? error.message : 'error'}`,
      );
    }
  }

  private logMetrics(): void {
    this.logger.log(`metrics ${JSON.stringify(this.handler.drainCounters())}`);
  }

  /** Called by the worker on SIGTERM, before the database is closed. */
  async stop(): Promise<void> {
    if (this.metrics) clearInterval(this.metrics);
    if (!this.client) return;
    // Let the message being processed finish (and acknowledge) before disconnecting.
    await this.queue.idle();
    this.logMetrics();
    await this.client.endAsync();
  }
}
