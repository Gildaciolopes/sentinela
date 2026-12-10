import { Injectable } from '@nestjs/common';
import { rateLimited } from './api-error.js';

/**
 * Small in-memory fixed-window limiter for the few unauthenticated or expensive routes. Per
 * process, which is enough for a single API instance; a shared store comes with horizontal
 * scaling. Expired buckets are pruned on access so memory stays bounded.
 */
@Injectable()
export class Throttle {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private static readonly MAX_BUCKETS = 50_000;

  /** Counts one hit; throws RATE_LIMITED (429) once `max` is exceeded within `windowMs`. */
  hit(key: string, max: number, windowMs = 60_000, now: number = Date.now()): void {
    if (this.buckets.size > Throttle.MAX_BUCKETS) this.prune(now);
    const bucket = this.buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      return;
    }
    bucket.count += 1;
    if (bucket.count > max) throw rateLimited();
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) if (now >= bucket.resetAt) this.buckets.delete(key);
    if (this.buckets.size > Throttle.MAX_BUCKETS) this.buckets.clear();
  }
}
