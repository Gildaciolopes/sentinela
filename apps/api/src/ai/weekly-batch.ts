import { WeeklyReportOutputSchema, type WeeklyReportOutput } from '@sentinela/schemas';
import { weeklyRequest } from './context.js';
import type { AiBatchClient, BatchRequestItem, BatchResult } from './client.js';
import { checkWeekly } from './fact-checks.js';
import type { AiStore, JobQueue, SiteRef, WeeklyMailPlanner } from './jobs.js';
import { estimateCostUsd } from './prices.js';
import type { AiRunner, UsageStore } from './runner.js';

/** A batch not ended this long after its submission is given up on (the provider's maximum). */
export const BATCH_MAX_AGE_MS = 24 * 3_600_000;
/** A batch row that never got a provider id (the worker died while submitting) is stale after this. */
export const BATCH_SUBMIT_GRACE_MS = 30 * 60_000;
/** After a cancel, the provider gets this long to end the batch; then every unstored item falls back. */
export const BATCH_CANCEL_GRACE_MS = 3_600_000;
/** An ended batch whose items are not all resolved this long after ending is force-resolved. */
export const BATCH_RESOLVE_MAX_MS = 24 * 3_600_000;
/** Polls in a row that throw while storing one item before it is given up on (normal fallback). */
export const ITEM_MAX_FAILURES = 3;

export type BatchStatus =
  'submitting' | 'in_progress' | 'canceling' | 'ended' | 'processed' | 'expired' | 'failed';
export type BatchItemState = 'submitted' | 'stored' | 'fallback';

export interface BatchRecord {
  id: string;
  providerBatchId: string | null;
  task: string;
  week: string;
  status: BatchStatus;
  submittedAt: Date;
  endedAt: Date | null;
  /** When the cancel was requested (status `canceling`). */
  canceledAt: Date | null;
  requestCount: number;
  error: string | null;
}

export interface BatchItemRef {
  id: string;
  tenantId: string;
  siteId: string;
  weekStart: string;
  state: BatchItemState;
  /** Polls in a row that threw while storing this item. */
  failures: number;
}

/** Platform-level batch rows (system client). */
export interface BatchDirectory {
  create(task: string, week: string, requestCount: number, now: Date): Promise<string>;
  attach(id: string, providerBatchId: string): Promise<void>;
  setStatus(
    id: string,
    status: BatchStatus,
    endedAt?: Date | null,
    error?: string | null,
  ): Promise<void>;
  /** `canceling`: the 24 h passed, the cancel was asked, and the batch is polled until it ends. */
  markCanceling(id: string, at: Date): Promise<void>;
  /** Batches that are not finished: submitting, in progress, canceling, or ended with results not stored yet. */
  open(): Promise<BatchRecord[]>;
  /** Every item of a batch, across tenants (ids only). */
  items(batchId: string): Promise<BatchItemRef[]>;
}

/** Tenant-owned batch items (tenant-scoped client). */
export interface BatchItemStore {
  batchItemExists(tenantId: string, siteId: string, weekStart: string): Promise<boolean>;
  addBatchItems(
    tenantId: string,
    batchId: string,
    rows: { siteId: string; weekStart: string }[],
  ): Promise<{ id: string; siteId: string; weekStart: string }[]>;
  setBatchItemState(tenantId: string, id: string, state: BatchItemState): Promise<void>;
  /** Counts one more failed attempt to store the item; returns the new count. */
  recordBatchItemFailure(tenantId: string, id: string): Promise<number>;
}

/** Parses the text of a batch result with the weekly schema; null when it is not valid JSON of that shape. */
export function parseWeeklyText(text: string): WeeklyReportOutput | null {
  try {
    const parsed = WeeklyReportOutputSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface WeeklyBatchOptions {
  /** Run the deterministic fact checks on a succeeded result (live mode). */
  factChecks: boolean;
  log?: { log(m: string): void; warn(m: string): void };
}

/**
 * The weekly reports through the Message Batches API (50% of the standard price). The hourly sweep
 * hands this the sites that are due; each gets its request built exactly as a normal call would
 * (same prompt, schema, model and effort; count_tokens shrink; budget gate), and all of them go
 * to the provider as ONE batch. The 10-minute poll stores the results of an ended batch and
 * e-mails them, once per site and week. Anything that is not a usable `succeeded` result (error,
 * expiry, cancellation) is handed to the normal `weekly-site` job on the routed model. A model
 * quality failure (unparseable text, max_tokens, a failed fact check) hands it over flagged
 * `escalate`, so it starts on the next model up with ONE call. A refusal is final: stored as
 * refused. A batch not ended after 24 hours is cancelled and polled until the provider ends it
 * (bounded: one more hour), so every billed `succeeded` result is stored; only items without a
 * usable result fall back. Each item is stored in isolation.
 */
export class WeeklyBatch {
  private readonly log: { log(m: string): void; warn(m: string): void };

  constructor(
    private readonly store: AiStore,
    private readonly items: BatchItemStore,
    private readonly directory: BatchDirectory,
    private readonly client: AiBatchClient,
    private readonly runner: AiRunner,
    private readonly usage: UsageStore,
    private readonly mail: WeeklyMailPlanner,
    private readonly queue: JobQueue,
    private readonly model: string,
    private readonly options: WeeklyBatchOptions,
  ) {
    this.log = options.log ?? console;
  }

  /** Submits the due sites as one batch per reported week; returns how many requests were sent. */
  async submit(due: { site: SiteRef; weekStart: string }[], now: Date): Promise<number> {
    const byWeek = new Map<string, SiteRef[]>();
    for (const d of due) {
      if (await this.store.weeklyReportExists(d.site.tenantId, d.site.id, d.weekStart)) continue;
      if (await this.items.batchItemExists(d.site.tenantId, d.site.id, d.weekStart)) continue;
      byWeek.set(d.weekStart, [...(byWeek.get(d.weekStart) ?? []), d.site]);
    }
    let sent = 0;
    for (const [weekStart, sites] of byWeek) sent += await this.submitWeek(weekStart, sites, now);
    return sent;
  }

  private async submitWeek(weekStart: string, sites: SiteRef[], now: Date): Promise<number> {
    const ready: { site: SiteRef; request: BatchRequestItem['request'] }[] = [];
    for (const site of sites) {
      const ctx = await this.store.weeklyContext(site.tenantId, site.id, weekStart);
      if (!ctx || ctx.devices.length === 0) continue;
      const prepared = await this.runner.prepare(
        site.tenantId,
        'weekly_report',
        (level) => weeklyRequest(ctx, level),
        now,
      );
      if (prepared.status === 'ready') {
        ready.push({ site, request: prepared.request });
        continue;
      }
      // Stored like a normal run would: the dashboard says why there is no report.
      await this.store.saveWeeklyReport(site.tenantId, site.id, weekStart, {
        status: prepared.status === 'budget_exceeded' ? 'budget_exceeded' : 'failed',
        failureReason:
          prepared.status === 'budget_exceeded' ? 'budget_exceeded' : 'context_too_large',
        model: this.model,
        escalated: false,
      });
    }
    if (ready.length === 0) return 0;

    // The local rows (batch + one item per site, whose ids are the requests' custom_ids) are
    // persisted BEFORE the provider is called, so a crash around `submit` leaves a trace to fall back.
    const batchId = await this.directory.create('weekly_report', weekStart, ready.length, now);
    const requests: BatchRequestItem[] = [];
    const tenants = [...new Set(ready.map((r) => r.site.tenantId))];
    const requestOf = new Map(ready.map((r) => [`${r.site.tenantId}/${r.site.id}`, r.request]));
    for (const tenantId of tenants) {
      const rows = ready
        .filter((r) => r.site.tenantId === tenantId)
        .map((r) => ({ siteId: r.site.id, weekStart }));
      for (const item of await this.items.addBatchItems(tenantId, batchId, rows)) {
        const request = requestOf.get(`${tenantId}/${item.siteId}`);
        if (request) requests.push({ customId: item.id, request });
      }
    }
    if (requests.length === 0) {
      await this.directory.setStatus(batchId, 'processed', now);
      return 0;
    }
    try {
      const { providerBatchId } = await this.client.submit('weekly_report', this.model, requests);
      await this.directory.attach(batchId, providerBatchId);
      this.log.log(`weekly batch: submitted ${requests.length} request(s) for ${weekStart}`);
      return requests.length;
    } catch (error) {
      // Nothing is lost: every site takes the normal path (a call each, with retries).
      const message = error instanceof Error ? error.message : 'submit failed';
      this.log.warn(`weekly batch: submit failed (${message}); falling back to normal calls`);
      await this.directory.setStatus(batchId, 'failed', now, message.slice(0, 300));
      await this.fallbackAll(batchId);
      return 0;
    }
  }

  /** The 10-minute poll: store the results of ended batches, give up on the ones past 24 hours. */
  async poll(now: Date): Promise<number> {
    let processed = 0;
    let firstError: unknown;
    for (const batch of await this.directory.open()) {
      try {
        if (await this.pollOne(batch, now)) processed += 1;
      } catch (error) {
        firstError ??= error;
        const message = error instanceof Error ? error.message : String(error);
        this.log.warn(
          `weekly batch ${batch.id}: poll failed (${message}); retried on the next poll`,
        );
      }
    }
    if (firstError) throw firstError;
    return processed;
  }

  private async pollOne(batch: BatchRecord, now: Date): Promise<boolean> {
    const age = now.getTime() - batch.submittedAt.getTime();
    if (!batch.providerBatchId) {
      if (age < BATCH_SUBMIT_GRACE_MS) return false;
      // The worker died around `client.submit`. The provider has no client idempotency key and its
      // batch listing is not part of the supported surface used here, so a batch that was created
      // but never attached cannot be found: its sites fall back (residual risk: one batch, at 50%
      // of the price, that is billed and ignored; see docs/architecture.md).
      await this.directory.setStatus(batch.id, 'failed', now, 'submit_interrupted');
      await this.fallbackAll(batch.id);
      return true;
    }
    if (batch.status !== 'ended') {
      const { status } = await this.client.retrieve(batch.providerBatchId);
      if (status !== 'ended') return this.waitOrCancel(batch, now, age);
      await this.directory.setStatus(batch.id, 'ended', now);
      batch = { ...batch, status: 'ended', endedAt: now };
    }
    return this.resolveEnded(batch, now);
  }

  /**
   * Not ended at the provider. Past 24 hours: cancel once (best effort), then keep polling until
   * the provider ends it, so every result that did succeed (and is billed) is stored; one hour after
   * the cancel it is given up on and every unstored item falls back.
   */
  private async waitOrCancel(batch: BatchRecord, now: Date, age: number): Promise<boolean> {
    if (batch.status === 'canceling') {
      const since = now.getTime() - (batch.canceledAt ?? batch.submittedAt).getTime();
      if (since < BATCH_CANCEL_GRACE_MS) return false;
      await this.directory.setStatus(batch.id, 'expired', now, 'not_ended_after_cancel');
      await this.fallbackAll(batch.id);
      return true;
    }
    if (age <= BATCH_MAX_AGE_MS) return false;
    try {
      await this.client.cancel(batch.providerBatchId as string);
    } catch (error) {
      this.log.warn(`weekly batch ${batch.id}: cancel failed (${(error as Error).message})`);
    }
    await this.directory.markCanceling(batch.id, now);
    return false;
  }

  /** An ended batch: store what succeeded; force-resolve what is still open 24 h after ending. */
  private async resolveEnded(batch: BatchRecord, now: Date): Promise<boolean> {
    let failure: unknown;
    try {
      await this.storeResults(batch);
    } catch (error) {
      failure = error; // the results stream failed: retried on the next poll
    }
    const pending = (await this.directory.items(batch.id)).filter((i) => i.state === 'submitted');
    if (pending.length === 0) {
      await this.directory.setStatus(batch.id, 'processed');
      return true;
    }
    const endedAt = batch.endedAt ?? now;
    if (now.getTime() - endedAt.getTime() > BATCH_RESOLVE_MAX_MS) {
      this.log.warn(
        `weekly batch ${batch.id}: ${pending.length} item(s) unresolved 24 h after ending; falling back`,
      );
      for (const item of pending) await this.fallback(item);
      await this.directory.setStatus(batch.id, 'processed');
      return true;
    }
    if (failure) throw failure;
    return false;
  }

  private async storeResults(batch: BatchRecord): Promise<void> {
    const pending = (await this.directory.items(batch.id)).filter((i) => i.state === 'submitted');
    if (pending.length === 0) return;
    const results = new Map<string, BatchResult>();
    for await (const r of this.client.results(batch.providerBatchId as string)) {
      results.set(r.customId, r);
    }
    for (const item of pending) {
      // One item must never block the others: a throw is counted, and the third in a row gives up.
      try {
        await this.storeItem(item, results.get(item.id));
      } catch (error) {
        await this.itemFailed(item, error);
      }
    }
  }

  private async itemFailed(item: BatchItemRef, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    try {
      const failures = await this.items.recordBatchItemFailure(item.tenantId, item.id);
      this.log.warn(`weekly batch item ${item.id}: storing failed (${message}) [${failures}]`);
      if (failures >= ITEM_MAX_FAILURES) await this.fallback(item);
    } catch (inner) {
      this.log.warn(
        `weekly batch item ${item.id}: could not record the failure (${(inner as Error).message})`,
      );
    }
  }

  private async storeItem(item: BatchItemRef, result: BatchResult | undefined): Promise<void> {
    // Not a model-quality failure (error, expiry, cancellation, no result): the normal call.
    if (!result || result.type !== 'succeeded') return this.fallback(item);

    // The call happened and is billed, usable or not: record it first (idempotent per item).
    const costUsd = estimateCostUsd(result.model, result.usage, (m) => this.log.warn(m), {
      batch: true,
    });
    await this.usage.record({
      tenantId: item.tenantId,
      task: 'weekly_report',
      model: result.model,
      ...result.usage,
      costUsd,
      escalated: false,
      batch: true,
      jobKey: `batch-${item.id}`,
    });

    // A report stored by an earlier run that crashed before marking the item: only plan the mail.
    const ref = await this.store.weeklyReportRef(item.tenantId, item.siteId, item.weekStart);
    if (ref) {
      if (ref.status === 'ok') await this.mail.plan(item.tenantId, item.siteId, ref.id);
      return this.items.setBatchItemState(item.tenantId, item.id, 'stored');
    }

    // A refusal is final (a bigger model would not change it): stored, no fallback.
    if (result.stopReason === 'refusal') {
      await this.store.saveWeeklyReport(item.tenantId, item.siteId, item.weekStart, {
        status: 'refused',
        failureReason: 'model_refused',
        model: result.model,
        escalated: false,
      });
      return this.items.setBatchItemState(item.tenantId, item.id, 'stored');
    }

    // Unusable answers (cut off, unparseable, failed fact check) are a model-quality failure: the
    // fallback job starts on the escalated model.
    const output = result.stopReason === 'end_turn' ? parseWeeklyText(result.text) : null;
    if (!output) return this.fallback(item, true);
    if (this.options.factChecks) {
      const ctx = await this.store.weeklyContext(item.tenantId, item.siteId, item.weekStart);
      const failure = ctx ? checkWeekly(output, ctx) : 'context_gone';
      if (failure) {
        this.log.warn(`weekly_report: batch answer failed a fact check (${failure})`);
        return this.fallback(item, true);
      }
    }
    const id = await this.store.saveWeeklyReport(item.tenantId, item.siteId, item.weekStart, {
      status: 'ok',
      output,
      model: result.model,
      escalated: false,
    });
    // `id` is null when the report appeared meanwhile: its own run planned the e-mails.
    if (id) await this.mail.plan(item.tenantId, item.siteId, id);
    await this.items.setBatchItemState(item.tenantId, item.id, 'stored');
  }

  /**
   * The normal `weekly-site` job takes over (idempotent job id). `escalate` starts it on the next
   * model up (one call): the runner keeps today's single normal call when escalation is off or
   * there is no bigger model.
   */
  private async fallback(item: BatchItemRef, escalate = false): Promise<void> {
    await this.queue.enqueueWeekly({
      tenantId: item.tenantId,
      siteId: item.siteId,
      weekStart: item.weekStart,
      ...(escalate ? { escalate: true } : {}),
    });
    await this.items.setBatchItemState(item.tenantId, item.id, 'fallback');
  }

  private async fallbackAll(batchId: string): Promise<void> {
    for (const item of await this.directory.items(batchId)) {
      if (item.state === 'submitted') await this.fallback(item);
    }
  }
}
