import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnnounceGate } from '../src/ingest/announce-gate.js';

describe('AnnounceGate', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const gate = (max = 100) => new AnnounceGate(1500, 30_000, max, () => Date.now());
  const never = () => new Promise<void>(() => undefined);

  it('waits for a fast announcement and keeps the breaker closed', async () => {
    const g = gate();
    let done = false;
    await g.run(async () => {
      await Promise.resolve();
      done = true;
    });
    expect(done).toBe(true);
    expect(g.open).toBe(false);
  });

  it('a timeout opens the breaker; the next 30 s do not wait; then it waits again', async () => {
    const g = gate();
    const first = g.run(never);
    await vi.advanceTimersByTimeAsync(1500);
    await first; // returned after waitMs, not forever
    expect(g.open).toBe(true);

    let returned = false;
    void g.run(never).then(() => (returned = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(returned).toBe(true); // no 1.5 s wait while open

    await vi.advanceTimersByTimeAsync(30_000);
    expect(g.open).toBe(false);
    let waited = true;
    void g.run(never).then(() => (waited = false));
    await vi.advanceTimersByTimeAsync(1000);
    expect(waited).toBe(true); // closed again: it is waiting for the announcement
    await vi.advanceTimersByTimeAsync(500);
    expect(waited).toBe(false);
  });

  it('a failing background announcement is swallowed', async () => {
    const g = gate();
    const first = g.run(never);
    await vi.advanceTimersByTimeAsync(1500);
    await first;
    await expect(g.run(() => Promise.reject(new Error('redis')))).resolves.toBeUndefined();
  });

  it('bounds the pending background announcements: beyond the cap they are dropped and counted', async () => {
    const g = gate(3);
    const first = g.run(never);
    await vi.advanceTimersByTimeAsync(1500);
    await first; // 1 pending, breaker open
    await g.run(never);
    await g.run(never); // 3 pending
    await g.run(never);
    await g.run(never);
    expect(g.inFlight).toBe(3);
    expect(g.dropped).toBe(2);
  });
});
