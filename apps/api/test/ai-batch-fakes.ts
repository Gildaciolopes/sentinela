import type {
  AiBatchClient,
  AiTask,
  BatchProviderStatus,
  BatchRequestItem,
  BatchResult,
} from '../src/ai/client.js';
import type {
  BatchDirectory,
  BatchItemRef,
  BatchItemState,
  BatchItemStore,
  BatchRecord,
  BatchStatus,
} from '../src/ai/weekly-batch.js';

/** A scripted Message Batches client: records what is submitted, answers from fields the test sets. */
export class FakeBatchClient implements AiBatchClient {
  submitted: { task: AiTask; model: string; items: BatchRequestItem[] }[] = [];
  status: BatchProviderStatus = 'in_progress';
  resultList: BatchResult[] = [];
  cancelled: string[] = [];
  retrieved = 0;
  resultsRead = 0;
  failSubmit: Error | null = null;
  failCancel = false;

  submit(task: AiTask, model: string, items: BatchRequestItem[]) {
    if (this.failSubmit) return Promise.reject(this.failSubmit);
    this.submitted.push({ task, model, items });
    return Promise.resolve({ providerBatchId: `msgbatch_${this.submitted.length}` });
  }
  retrieve() {
    this.retrieved += 1;
    return Promise.resolve({ status: this.status });
  }
  async *results(): AsyncIterable<BatchResult> {
    this.resultsRead += 1;
    for (const r of this.resultList) yield r;
  }
  cancel(id: string) {
    if (this.failCancel) return Promise.reject(new Error('cancel failed'));
    this.cancelled.push(id);
    return Promise.resolve();
  }
}

/** Platform-level batch rows and the tenant-owned items, in memory. Records every tenant it is asked for. */
export class MemoryBatchState implements BatchDirectory, BatchItemStore {
  batches = new Map<string, BatchRecord>();
  rows: (BatchItemRef & { batchId: string })[] = [];
  /** The tenantId of every tenant-owned call, for the isolation test. */
  tenantCalls: string[] = [];
  private seq = 0;

  create(task: string, week: string, requestCount: number, now: Date): Promise<string> {
    const id = `batch-${(this.seq += 1)}`;
    this.batches.set(id, {
      id,
      providerBatchId: null,
      task,
      week,
      status: 'submitting',
      submittedAt: now,
      endedAt: null,
      canceledAt: null,
      requestCount,
      error: null,
    });
    return Promise.resolve(id);
  }
  attach(id: string, providerBatchId: string): Promise<void> {
    const b = this.batches.get(id)!;
    b.providerBatchId = providerBatchId;
    b.status = 'in_progress';
    return Promise.resolve();
  }
  setStatus(
    id: string,
    status: BatchStatus,
    endedAt: Date | null = null,
    error: string | null = null,
  ) {
    const b = this.batches.get(id)!;
    b.status = status;
    if (endedAt) b.endedAt = endedAt;
    if (error) b.error = error;
    return Promise.resolve();
  }
  markCanceling(id: string, at: Date): Promise<void> {
    const b = this.batches.get(id)!;
    b.status = 'canceling';
    b.canceledAt = at;
    return Promise.resolve();
  }
  open(): Promise<BatchRecord[]> {
    return Promise.resolve(
      [...this.batches.values()].filter((b) =>
        ['submitting', 'in_progress', 'canceling', 'ended'].includes(b.status),
      ),
    );
  }
  items(batchId: string): Promise<BatchItemRef[]> {
    return Promise.resolve(this.rows.filter((i) => i.batchId === batchId));
  }

  batchItemExists(tenantId: string, siteId: string, weekStart: string): Promise<boolean> {
    this.tenantCalls.push(tenantId);
    return Promise.resolve(
      this.rows.some(
        (i) => i.tenantId === tenantId && i.siteId === siteId && i.weekStart === weekStart,
      ),
    );
  }
  addBatchItems(tenantId: string, batchId: string, rows: { siteId: string; weekStart: string }[]) {
    this.tenantCalls.push(tenantId);
    const made = rows.map((r) => ({
      id: `item-${(this.seq += 1)}`,
      tenantId,
      batchId,
      siteId: r.siteId,
      weekStart: r.weekStart,
      state: 'submitted' as BatchItemState,
      failures: 0,
    }));
    this.rows.push(...made);
    return Promise.resolve(
      made.map((m) => ({ id: m.id, siteId: m.siteId, weekStart: m.weekStart })),
    );
  }
  recordBatchItemFailure(tenantId: string, id: string): Promise<number> {
    this.tenantCalls.push(tenantId);
    const item = this.rows.find((i) => i.id === id && i.tenantId === tenantId);
    if (!item) return Promise.resolve(0);
    item.failures += 1;
    return Promise.resolve(item.failures);
  }
  setBatchItemState(tenantId: string, id: string, state: BatchItemState): Promise<void> {
    this.tenantCalls.push(tenantId);
    const item = this.rows.find((i) => i.id === id && i.tenantId === tenantId);
    if (item) item.state = state;
    return Promise.resolve();
  }
}
