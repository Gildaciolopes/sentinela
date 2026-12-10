/**
 * Runs jobs one at a time in arrival order, holding at most `limit` waiting jobs in memory. A job
 * offered while the queue is full is dropped (newest first) and counted: the device resends an
 * alarm event that was never acknowledged, and telemetry is best effort.
 */
export class BoundedQueue<T> {
  private readonly items: T[] = [];
  private running: Promise<void> | null = null;
  dropped = 0;

  constructor(
    private readonly limit: number,
    private readonly work: (item: T) => Promise<void>,
  ) {}

  get size(): number {
    return this.items.length;
  }

  /** Returns false when the item was dropped because the queue is full. */
  push(item: T): boolean {
    if (this.items.length >= this.limit) {
      this.dropped++;
      return false;
    }
    this.items.push(item);
    this.running ??= this.drain();
    return true;
  }

  /** Returns and zeroes the drop count. */
  takeDropped(): number {
    const n = this.dropped;
    this.dropped = 0;
    return n;
  }

  /** Resolves when everything queued so far has been processed. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private async drain(): Promise<void> {
    try {
      for (let item = this.items.shift(); item !== undefined; item = this.items.shift()) {
        try {
          await this.work(item);
        } catch {
          // `work` reports its own failures; one bad message never stops the queue.
        }
      }
    } finally {
      this.running = null;
    }
  }
}
