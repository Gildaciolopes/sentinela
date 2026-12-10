/**
 * Keeps a slow Redis from slowing ingestion. `run` waits for the announcement for at most
 * `waitMs`; when that wait times out the breaker opens for `openMs`, during which announcements
 * are fired in the background without waiting (a failure is swallowed: the 5-minute sweep
 * re-plans alarms that have no notifications). The announcements still in flight are bounded:
 * beyond `maxPending` a new one is dropped and counted, again left to the sweep.
 */
export class AnnounceGate {
  private openUntil = 0;
  private pending = 0;
  private droppedCount = 0;

  constructor(
    private readonly waitMs: number,
    private readonly openMs = 30_000,
    private readonly maxPending = 100,
    private readonly now: () => number = Date.now,
  ) {}

  get dropped(): number {
    return this.droppedCount;
  }

  get inFlight(): number {
    return this.pending;
  }

  get open(): boolean {
    return this.now() < this.openUntil;
  }

  async run(work: () => Promise<void>): Promise<void> {
    if (this.pending >= this.maxPending) {
      this.droppedCount += 1;
      return;
    }
    this.pending += 1;
    const running = work()
      .catch(() => undefined)
      .finally(() => {
        this.pending -= 1;
      });
    if (this.open) return; // fire and forget while the breaker is open

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), this.waitMs);
    });
    try {
      if ((await Promise.race([running.then(() => false as const), timedOut])) === true) {
        this.openUntil = this.now() + this.openMs;
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
