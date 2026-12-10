import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import { CONFIG, type WorkerConfig } from '../config.js';
import { dailyLimitFor, utcDay, type MailKind } from './schedule.js';

export type Reservation = { ok: true } | { ok: false; reason: 'budget' | 'cap' };

/** The daily e-mail counter. `reserve` counts the e-mail before it is sent; `release` gives it back. */
export interface MailBudget {
  reserve(kind: MailKind, now?: Date): Promise<Reservation>;
  release(now?: Date): Promise<void>;
  /** Counts a skipped message (for the logs and for later inspection). */
  countSkip(kind: MailKind, now?: Date): Promise<void>;
}

/** Pure decision shared by the Redis script and the in-memory budget used in tests. */
export function decide(kind: MailKind, sentToday: number, cap: number): Reservation {
  if (sentToday < dailyLimitFor(kind, cap)) return { ok: true };
  return { ok: false, reason: sentToday >= cap ? 'cap' : 'budget' };
}

export class MemoryMailBudget implements MailBudget {
  readonly sent = new Map<string, number>();
  readonly skipped = new Map<string, number>();
  constructor(private readonly cap: number) {}

  reserve(kind: MailKind, now = new Date()): Promise<Reservation> {
    const day = utcDay(now);
    const count = this.sent.get(day) ?? 0;
    const result = decide(kind, count, this.cap);
    if (result.ok) this.sent.set(day, count + 1);
    return Promise.resolve(result);
  }

  release(now = new Date()): Promise<void> {
    const day = utcDay(now);
    this.sent.set(day, Math.max(0, (this.sent.get(day) ?? 0) - 1));
    return Promise.resolve();
  }

  countSkip(kind: MailKind, now = new Date()): Promise<void> {
    const key = `${utcDay(now)}:${kind}`;
    this.skipped.set(key, (this.skipped.get(key) ?? 0) + 1);
    return Promise.resolve();
  }
}

// Atomic check-and-increment: returns the new count, or -(count + 1) when over the limit.
const RESERVE = `
local c = tonumber(redis.call('GET', KEYS[1]) or '0')
if c >= tonumber(ARGV[1]) then return -(c + 1) end
c = redis.call('INCR', KEYS[1])
redis.call('EXPIRE', KEYS[1], 172800)
return c
`;

/** Counters in Redis per UTC day: `mail:sent:<day>` and `mail:skipped:<day>:<kind>`. */
@Injectable()
export class RedisMailBudget implements MailBudget, OnModuleDestroy {
  private readonly redis: Redis;
  private readonly cap: number;

  constructor(@Inject(CONFIG) config: WorkerConfig) {
    this.cap = config.mailDailyCap;
    this.redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
    this.redis.on('error', () => undefined);
  }

  async reserve(kind: MailKind, now = new Date()): Promise<Reservation> {
    const key = `mail:sent:${utcDay(now)}`;
    const r = Number(await this.redis.eval(RESERVE, 1, key, String(dailyLimitFor(kind, this.cap))));
    if (r > 0) return { ok: true };
    return decide(kind, -r - 1, this.cap) as Reservation;
  }

  async release(now = new Date()): Promise<void> {
    await this.redis.decr(`mail:sent:${utcDay(now)}`);
  }

  async countSkip(kind: MailKind, now = new Date()): Promise<void> {
    const key = `mail:skipped:${utcDay(now)}:${kind}`;
    await this.redis.incr(key);
    await this.redis.expire(key, 172800);
  }

  onModuleDestroy(): void {
    this.redis.disconnect();
  }
}
