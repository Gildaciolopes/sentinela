import { describe, expect, it } from 'vitest';
import { BoundedQueue } from '../src/ingest/bounded-queue.js';

const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
};

describe('BoundedQueue', () => {
  it('processes items one at a time, in order', async () => {
    const seen: number[] = [];
    let active = 0;
    let maxActive = 0;
    const q = new BoundedQueue<number>(10, async (n) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      seen.push(n);
      active--;
    });
    for (const n of [1, 2, 3, 4]) q.push(n);
    await q.idle();
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(maxActive).toBe(1);
  });

  it('drops the newest item and counts it when full, keeping the older ones', async () => {
    const g = gate();
    const seen: number[] = [];
    const q = new BoundedQueue<number>(2, async (n) => {
      if (n === 0) await g.promise;
      seen.push(n);
    });
    expect(q.push(0)).toBe(true); // taken by the worker at once: the buffer is empty again
    expect([q.push(1), q.push(2), q.push(3), q.push(4)]).toEqual([true, true, false, false]);
    expect(q.dropped).toBe(2);
    expect(q.takeDropped()).toBe(2);
    expect(q.dropped).toBe(0);
    g.open();
    await q.idle();
    expect(seen).toEqual([0, 1, 2]);
  });

  it('keeps going after a failing job and accepts new items afterwards', async () => {
    const seen: number[] = [];
    const q = new BoundedQueue<number>(5, (n) => {
      if (n === 1) return Promise.reject(new Error('boom'));
      seen.push(n);
      return Promise.resolve();
    });
    q.push(1);
    q.push(2);
    await q.idle();
    q.push(3);
    await q.idle();
    expect(seen).toEqual([2, 3]);
  });
});
