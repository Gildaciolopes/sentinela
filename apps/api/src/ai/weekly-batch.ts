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

export type BatchStatus =
  'submitting' | 'in_progress' | 'ended' | 'processed' | 'expired' | 'failed';
export type BatchItemState = 'submitted' | 'stored' | 'fallback';

export interface BatchRecord {
  id: string;
  providerBatchId: string | null;
  task: string;
  week: string;
  status: BatchStatus;
  submittedAt: Date;
  endedAt: Date | null;
  requestCount: number;
  error: string | null;
}

export interface BatchItemRef {
  id: string;
  tenantId: string;
  siteId: string;
  weekStart: string;
  state: BatchItemState;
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
  /** Batches that are not finished: submitting, in progress, or ended with results not stored yet. */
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
 * expiry, cancellation, unparseable text, a fact check that fails) is handed to the normal
 * `weekly-site` job instead: ONE ordinary call through the runner, which may escalate. A batch not
 * ended after 24 hours is cancelled (best effort) and every site falls back the same way.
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
      await this.directory.setStatus(batch.id, 'failed', now, 'submit_interrupted');
      await this.fallbackAll(batch.id);
      return true;
    }
    if (batch.status !== 'ended') {
      const { status } = await this.client.retrieve(batch.providerBatchId);
      if (status !== 'ended') {
        if (age <= BATCH_MAX_AGE_MS) return false;
        // Past the provider's 24 hours: cancel (best effort) and fall back per site.
        try {
          await this.client.cancel(batch.providerBatchId);
        } catch (error) {
          this.log.warn(`weekly batch ${batch.id}: cancel failed (${(error as Error).message})`);
        }
        await this.directory.setStatus(batch.id, 'expired', now, 'not_ended_after_24h');
        await this.fallbackAll(batch.id);
        return true;
      }
      await this.directory.setStatus(batch.id, 'ended', now);
    }
    await this.storeResults(batch);
    await this.directory.setStatus(batch.id, 'processed');
    return true;
  }

  private async storeResults(batch: BatchRecord): Promise<void> {
    const pending = (await this.directory.items(batch.id)).filter((i) => i.state === 'submitted');
    if (pending.length === 0) return;
    const results = new Map<string, BatchResult>();
    for await (const r of this.client.results(batch.providerBatchId as string)) {
      results.set(r.customId, r);
    }
    for (const item of pending) await this.storeItem(item, results.get(item.id));
  }

  private async storeItem(item: BatchItemRef, result: BatchResult | undefined): Promise<void> {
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

    const output = result.stopReason === 'end_turn' ? parseWeeklyText(result.text) : null;
    if (!output) return this.fallback(item);
    if (this.options.factChecks) {
      const ctx = await this.store.weeklyContext(item.tenantId, item.siteId, item.weekStart);
      const failure = ctx ? checkWeekly(output, ctx) : 'context_gone';
      if (failure) {
        this.log.warn(`weekly_report: batch answer failed a fact check (${failure})`);
        return this.fallback(item);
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

  /** The normal `weekly-site` job takes over (idempotent job id; it runs the runner, with escalation). */
  private async fallback(item: BatchItemRef): Promise<void> {
    await this.queue.enqueueWeekly({
      tenantId: item.tenantId,
      siteId: item.siteId,
      weekStart: item.weekStart,
    });
    await this.items.setBatchItemState(item.tenantId, item.id, 'fallback');
  }

  private async fallbackAll(batchId: string): Promise<void> {
    for (const item of await this.directory.items(batchId)) {
      if (item.state === 'submitted') await this.fallback(item);
    }
  }
}
