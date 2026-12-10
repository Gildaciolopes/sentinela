import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import { CONFIG } from '../config.js';

/** What travels on Redis pub/sub: an id only. Receivers load the alarm through their own scope. */
export interface AlarmSignal {
  type: 'opened' | 'closed' | 'acknowledged';
  alarmId: string;
}

export const alarmChannel = (tenantId: string): string => `alarms:${tenantId}`;

/** Parses a pub/sub payload; anything unexpected is dropped. */
export function parseSignal(raw: string): AlarmSignal | null {
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'object' || v === null) return null;
    const { type, alarmId } = v as Record<string, unknown>;
    if (
      (type === 'opened' || type === 'closed' || type === 'acknowledged') &&
      typeof alarmId === 'string' &&
      alarmId.length > 0
    ) {
      return { type, alarmId };
    }
  } catch {
    // not JSON
  }
  return null;
}

type Listener = (signal: AlarmSignal) => void;

/**
 * Live alarm updates over Redis pub/sub, channel `alarms:<tenantId>`. The worker and the API publish;
 * the API subscribes (one shared subscriber connection, fan-out in process). Publishing never
 * throws: a missed live update must not fail an alarm write (the dashboard also refetches).
 */
@Injectable()
export class AlarmBus implements OnModuleDestroy {
  private readonly logger = new Logger('AlarmBus');
  private readonly url: string;
  private pub?: Redis;
  private sub?: Redis;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(@Inject(CONFIG) config: { redisUrl: string }) {
    this.url = config.redisUrl;
  }

  private client(): Redis {
    if (!this.pub) {
      this.pub = new Redis(this.url, { lazyConnect: false, maxRetriesPerRequest: 1 });
      this.pub.on('error', () => undefined);
    }
    return this.pub;
  }

  async publish(tenantId: string, signal: AlarmSignal): Promise<void> {
    try {
      await this.client().publish(alarmChannel(tenantId), JSON.stringify(signal));
    } catch (error) {
      this.logger.warn(
        `live update not published: ${error instanceof Error ? error.message : 'error'}`,
      );
    }
  }

  /** Calls `listener` for each signal of the tenant; returns the unsubscribe function. */
  subscribe(tenantId: string, listener: Listener): () => void {
    if (!this.sub) {
      this.sub = new Redis(this.url, { maxRetriesPerRequest: null });
      this.sub.on('error', () => undefined);
      this.sub.on('message', (channel: string, message: string) => {
        const set = this.listeners.get(channel);
        if (!set) return;
        const signal = parseSignal(message);
        if (signal) for (const l of set) l(signal);
      });
    }
    const channel = alarmChannel(tenantId);
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
      void this.sub.subscribe(channel).catch(() => undefined);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(channel);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(channel);
        void this.sub?.unsubscribe(channel).catch(() => undefined);
      }
    };
  }

  onModuleDestroy(): void {
    this.pub?.disconnect();
    this.sub?.disconnect();
  }
}
