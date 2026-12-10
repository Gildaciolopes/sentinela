import { Injectable } from '@nestjs/common';
import { rateLimited } from './api-error.js';

/**
 * Small in-memory fixed-window limiter for the few unauthenticated or expensive routes. Per
 * process, which is enough for a single API instance; a shared store comes with horizontal
 * scaling. Memory stays bounded: expired buckets are pruned first and, if the map is still over
 * the cap, the least recently used buckets are evicted one by one. The map is never cleared as a
 * whole, so flooding it with new keys cannot wipe the limit of an address that is already blocked.
 */
@Injectable()
export class Throttle {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  /** Public so a test can use a small cap. */
  maxBuckets = 50_000;

  /** Counts one hit; throws RATE_LIMITED (429) once `max` is exceeded within `windowMs`. */
  hit(key: string, max: number, windowMs = 60_000, now: number = Date.now()): void {
    const bucket = this.buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      this.buckets.delete(key);
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      if (this.buckets.size > this.maxBuckets) this.evict(now);
      return;
    }
    // Re-insert so the Map's iteration order is least recently used first.
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
    bucket.count += 1;
    if (bucket.count > max) throw rateLimited();
  }

  private evict(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now >= bucket.resetAt) this.buckets.delete(key);
    }
    for (const key of this.buckets.keys()) {
      if (this.buckets.size <= this.maxBuckets) break;
      this.buckets.delete(key);
    }
  }
}
