import { describe, expect, it } from 'vitest';
import { AiUsageReportSchema, type WeeklyReportOutput } from '@sentinela/schemas';
import {
  AnthropicBatchClient,
  buildBatchParams,
  type BatchSdkLike,
} from '../src/ai/anthropic-batch-client.js';
import { TASK_EFFORT, type AiRequest } from '../src/ai/client.js';
import { AiJobs, type WeeklyMailPlanner } from '../src/ai/jobs.js';
import { BATCH_DISCOUNT, estimateCostUsd } from '../src/ai/prices.js';
import { DEFAULT_ROUTING, DEFAULT_TASK_MODELS } from '../src/ai/routing.js';
import { AiRunner } from '../src/ai/runner.js';
import {
  BATCH_CANCEL_GRACE_MS,
  BATCH_MAX_AGE_MS,
  BATCH_RESOLVE_MAX_MS,
  ITEM_MAX_FAILURES,
  parseWeeklyText,
  WeeklyBatch,
} from '../src/ai/weekly-batch.js';
import { weeklyRequest } from '../src/ai/context.js';
import { FakeBatchClient, MemoryBatchState } from './ai-batch-fakes.js';
import { DEVICE, MemoryAiStore, MemoryUsage, ScriptedClient, usage } from './ai-fakes.js';

const quiet = { log: () => undefined, warn: () => undefined };
const SONNET = 'claude-sonnet-5-5';
const WEEK = '2026-12-07';
// Monday 2026-12-14, 08:30 in Sao Paulo (UTC-3).
const MONDAY = new Date('2026-12-14T11:30:00Z');
const WEEKLY: WeeklyReportOutput = {
  summary: 'Semana tranquila.',
  highlights: [],
  risks: [],
  actions: [],
  equipment: [{ name: 'Freezer 2', line: 'ok' }],
};
const succeeded = (customId: string, text: string, over = {}) => ({
  customId,
  type: 'succeeded' as const,
  text,
  usage: usage({ inputTokens: 2_000_000, outputTokens: 1_000_000 }),
  model: SONNET,
  stopReason: 'end_turn' as const,
  ...over,
});

function setup(budget = 5) {
  const client = new ScriptedClient();
  const store = new MemoryAiStore();
  const usageStore = new MemoryUsage();
  const batchClient = new FakeBatchClient();
  const state = new MemoryBatchState();
  const planned: string[] = [];
  const queued: { tenantId: string; siteId: string; weekStart: string; escalate?: boolean }[] = [];
  const mail: WeeklyMailPlanner = {
    plan: (tenantId, siteId, reportId) => {
      planned.push(`${tenantId}/${siteId}/${reportId}`);
      return Promise.resolve(1);
    },
  };
  const queue = {
    enqueueWeekly: (j: (typeof queued)[number]) => (queued.push(j), Promise.resolve()),
  };
  const runner = new AiRunner(client, usageStore, budget, quiet, DEFAULT_ROUTING);
  const batch = (factChecks = true) =>
    new WeeklyBatch(store, state, state, batchClient, runner, usageStore, mail, queue, SONNET, {
      factChecks,
      log: quiet,
    });
  const sites = (...ids: string[]) =>
    ids.map((id) => ({
      site: { id: `s-${id}`, tenantId: `t-${id}`, timezone: 'America/Sao_Paulo' },
      weekStart: WEEK,
    }));
  return {
    client,
    store,
    usageStore,
    batchClient,
    state,
    planned,
    queued,
    runner,
    batch,
    sites,
    queue,
    mail,
  };
}

const idsOf = (b: FakeBatchClient) => b.submitted.flatMap((s) => s.items.map((i) => i.customId));

describe('weekly batch: submit', () => {
  it('sends every due site as ONE batch, with opaque custom ids and the normal request', async () => {
    const { batchClient, state, batch, sites, store } = setup();
    expect(await batch().submit(sites('a', 'b', 'c'), MONDAY)).toBe(3);

    expect(batchClient.submitted).toHaveLength(1);
    const sent = batchClient.submitted[0]!;
    expect(sent.task).toBe('weekly_report');
    expect(sent.model).toBe(SONNET);
    expect(sent.items).toHaveLength(3);
    // The same request a normal run builds (system, user, schema).
    const expected = weeklyRequest((await store.weeklyContext('t-a', 's-a', WEEK))!, 0)!;
    expect(sent.items[0]!.request.system).toBe(expected.system);
    expect(sent.items[0]!.request.user).toBe(expected.user);
    // custom_id is the item id: no tenant, site or device name in it.
    for (const i of sent.items) expect(i.customId).toMatch(/^item-\d+$/);
    // One platform row, one tenant-owned item per site, mapped to the custom id.
    const batchRow = [...state.batches.values()][0]!;
    expect(batchRow).toMatchObject({
      task: 'weekly_report',
      week: WEEK,
      status: 'in_progress',
      requestCount: 3,
      providerBatchId: 'msgbatch_1',
    });
    expect(state.rows.map((r) => [r.id, r.tenantId, r.siteId, r.state])).toEqual([
      ['item-2', 't-a', 's-a', 'submitted'],
      ['item-3', 't-b', 's-b', 'submitted'],
      ['item-4', 't-c', 's-c', 'submitted'],
    ]);
    expect(idsOf(batchClient)).toEqual(['item-2', 'item-3', 'item-4']);
  });

  it('the request params match the normal call minus the fallback beta, with the JSON schema format', async () => {
    const req: AiRequest<WeeklyReportOutput> = weeklyRequest(
      {
        site: { name: 'S', timezone: 'UTC' },
        weekStart: WEEK,
        weekEnd: '2026-12-14',
        devices: [DEVICE],
      },
      0,
    )!;
    const p = buildBatchParams(SONNET, 'weekly_report', req) as {
      model: string;
      output_config: { effort: string; format: { type: string; schema: unknown } };
      system: { cache_control: unknown }[];
      betas?: unknown;
      fallbacks?: unknown;
    };
    expect(p.model).toBe(SONNET);
    expect(p.output_config.effort).toBe(TASK_EFFORT.weekly_report);
    expect(p.output_config.format.type).toBe('json_schema');
    expect(p.output_config.format.schema).toBeTypeOf('object');
    expect(p.system[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(p.betas).toBeUndefined();
    expect(p.fallbacks).toBeUndefined();
    // Opus too: the fallback parameter is rejected on the Batches API.
    const opus = buildBatchParams('claude-opus-5-5', 'weekly_report', req);
    expect(opus['betas']).toBeUndefined();
    expect(opus['fallbacks']).toBeUndefined();
  });

  it('the budget gate runs per tenant: an over-budget tenant gets a stored row, not a request', async () => {
    const { usageStore, store, batchClient, batch, sites } = setup(1);
    usageStore.rows.push({
      tenantId: 't-b',
      task: 'weekly_report',
      model: SONNET,
      ...usage(),
      costUsd: 2,
      escalated: false,
    });
    expect(await batch().submit(sites('a', 'b'), MONDAY)).toBe(1);
    expect(idsOf(batchClient)).toHaveLength(1);
    expect(store.unavailable.get(`t-b/s-b/${WEEK}`)).toEqual({
      status: 'budget_exceeded',
      failureReason: 'budget_exceeded',
    });
  });

  it('a context that never fits is stored as failed, the rest still goes', async () => {
    const { client, store, batchClient, batch, sites } = setup();
    client.tokens = (r) => (r.user.includes('Padaria') ? 1_000_000 : 1000);
    // Both sites share the SITE name 'Padaria Centro': every level is too large, nothing is sent.
    expect(await batch().submit(sites('a'), MONDAY)).toBe(0);
    expect(batchClient.submitted).toHaveLength(0);
    expect(store.unavailable.get(`t-a/s-a/${WEEK}`)?.failureReason).toBe('context_too_large');
  });

  it('skips sites that already have a report or a batch item (never submitted twice)', async () => {
    const { batchClient, batch, sites, store } = setup();
    await batch().submit(sites('a'), MONDAY);
    expect(await batch().submit(sites('a', 'b'), MONDAY)).toBe(1); // a: item exists
    store.reports.set(`t-c/s-c/${WEEK}`, WEEKLY);
    expect(await batch().submit(sites('c'), MONDAY)).toBe(0); // c: report exists
    expect(batchClient.submitted).toHaveLength(2);
  });

  it('a failed submit hands every site to the normal path', async () => {
    const { batchClient, state, queued, batch, sites } = setup();
    batchClient.failSubmit = new Error('boom');
    expect(await batch().submit(sites('a', 'b'), MONDAY)).toBe(0);
    expect([...state.batches.values()][0]).toMatchObject({ status: 'failed', error: 'boom' });
    expect(queued.map((q) => q.siteId).sort()).toEqual(['s-a', 's-b']);
    expect(state.rows.map((r) => r.state)).toEqual(['fallback', 'fallback']);
  });
});

describe('weekly batch: poll', () => {
  it('leaves a batch that is still in progress alone', async () => {
    const { batchClient, state, batch, sites, queued } = setup();
    const b = batch();
    await b.submit(sites('a'), MONDAY);
    expect(await b.poll(new Date(MONDAY.getTime() + 600_000))).toBe(0);
    expect(batchClient.retrieved).toBe(1);
    expect(batchClient.resultsRead).toBe(0);
    expect([...state.batches.values()][0]!.status).toBe('in_progress');
    expect(queued).toHaveLength(0);
  });

  it('stores succeeded reports (discounted usage, one e-mail) and falls back for the rest', async () => {
    const { batchClient, state, store, usageStore, planned, queued, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a', 'b', 'c', 'd', 'e'), MONDAY);
    const [a, bb, c, d] = idsOf(batchClient);
    batchClient.status = 'ended';
    batchClient.resultList = [
      succeeded(a!, JSON.stringify(WEEKLY)),
      { customId: bb!, type: 'errored' },
      { customId: c!, type: 'expired' },
      succeeded(d!, 'not json at all'),
      // e: no result at all (canceled batches may omit it)
    ];
    const later = new Date(MONDAY.getTime() + 3_600_000);
    expect(await b.poll(later)).toBe(1);

    // a: stored, e-mailed once, usage recorded as a batch call at half price.
    expect(store.reports.get(`t-a/s-a/${WEEK}`)).toEqual(WEEKLY);
    expect(planned).toEqual([`t-a/s-a/report-t-a/s-a/${WEEK}`]);
    const row = usageStore.rows.find((r) => r.jobKey === `batch-${a!}`)!;
    expect(row.batch).toBe(true);
    expect(row.escalated).toBe(false);
    // 2M in x $2 + 1M out x $10 = $14, halved.
    expect(row.costUsd).toBeCloseTo(7, 6);
    // b, c, d (unparseable) and e (missing) take the normal path, once each.
    expect(queued.map((q) => q.siteId).sort()).toEqual(['s-b', 's-c', 's-d', 's-e']);
    expect(store.reports.has(`t-b/s-b/${WEEK}`)).toBe(false);
    // The unparseable answer was billed, so it is recorded too.
    expect(usageStore.rows.some((r) => r.jobKey === `batch-${d!}` && r.batch)).toBe(true);
    expect(usageStore.rows.some((r) => r.jobKey === `batch-${bb!}`)).toBe(false);
    expect(state.rows.map((r) => r.state)).toEqual([
      'stored',
      'fallback',
      'fallback',
      'fallback',
      'fallback',
    ]);
    expect([...state.batches.values()][0]).toMatchObject({ status: 'processed' });
    expect([...state.batches.values()][0]!.endedAt).toEqual(later);
  });

  it('never e-mails twice: a processed batch is not read again, a replay only re-plans idempotently', async () => {
    const { batchClient, state, planned, queued, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a'), MONDAY);
    batchClient.status = 'ended';
    batchClient.resultList = [succeeded(idsOf(batchClient)[0]!, JSON.stringify(WEEKLY))];
    await b.poll(MONDAY);
    await b.poll(MONDAY);
    await b.poll(MONDAY);
    expect(planned).toHaveLength(1);
    expect(batchClient.resultsRead).toBe(1);

    // A crash after storing but before the item was marked: the replay finds the report and only
    // re-plans (planning itself is idempotent per recipient); no second report, no fallback.
    state.rows[0]!.state = 'submitted';
    state.batches.get('batch-1')!.status = 'ended';
    await b.poll(MONDAY);
    expect(planned).toHaveLength(2);
    expect(planned[1]).toBe(planned[0]);
    expect(queued).toHaveLength(0);
    expect(state.rows[0]!.state).toBe('stored');
  });

  it('a succeeded answer that fails the fact checks falls back, with the usage still recorded', async () => {
    const { batchClient, usageStore, queued, store, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a'), MONDAY);
    batchClient.status = 'ended';
    const wrong = { ...WEEKLY, equipment: [{ name: 'Camara Inexistente 9', line: 'ok' }] };
    batchClient.resultList = [succeeded(idsOf(batchClient)[0]!, JSON.stringify(wrong))];
    await b.poll(MONDAY);
    expect(store.reports.size).toBe(0);
    expect(queued).toHaveLength(1);
    expect(usageStore.rows).toHaveLength(1);
  });

  it('a cut-off answer falls back flagged to start on the escalated model', async () => {
    const { batchClient, queued, usageStore, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a', 'b'), MONDAY);
    const [a, bb] = idsOf(batchClient);
    batchClient.status = 'ended';
    batchClient.resultList = [
      succeeded(a!, JSON.stringify(WEEKLY), { stopReason: 'max_tokens' }),
      succeeded(bb!, 'not json'),
    ];
    await b.poll(MONDAY);
    expect(queued).toHaveLength(2);
    expect(queued.every((q) => q.escalate === true)).toBe(true);
    expect(usageStore.rows).toHaveLength(2); // both calls were billed
  });

  it('a failed fact check falls back escalated', async () => {
    const { batchClient, queued, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a'), MONDAY);
    batchClient.status = 'ended';
    const wrong = { ...WEEKLY, equipment: [{ name: 'Camara Inexistente 9', line: 'ok' }] };
    batchClient.resultList = [succeeded(idsOf(batchClient)[0]!, JSON.stringify(wrong))];
    await b.poll(MONDAY);
    expect(queued).toEqual([expect.objectContaining({ siteId: 's-a', escalate: true })]);
  });

  it('a refusal is final: stored as refused, no fallback, no e-mail', async () => {
    const { batchClient, queued, store, state, planned, usageStore, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a'), MONDAY);
    batchClient.status = 'ended';
    batchClient.resultList = [succeeded(idsOf(batchClient)[0]!, '', { stopReason: 'refusal' })];
    await b.poll(MONDAY);
    expect(queued).toHaveLength(0);
    expect(planned).toHaveLength(0);
    expect(store.reports.size).toBe(0);
    expect(store.unavailable.get(`t-a/s-a/${WEEK}`)).toEqual({
      status: 'refused',
      failureReason: 'model_refused',
    });
    expect(state.rows[0]!.state).toBe('stored');
    expect(usageStore.rows).toHaveLength(1);
  });

  it('errored, expired, canceled and missing results fall back on the primary model (not escalated)', async () => {
    const { batchClient, queued, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a', 'b', 'c', 'd'), MONDAY);
    const [a, bb, c] = idsOf(batchClient);
    batchClient.status = 'ended';
    batchClient.resultList = [
      { customId: a!, type: 'errored' },
      { customId: bb!, type: 'expired' },
      { customId: c!, type: 'canceled' },
    ];
    await b.poll(MONDAY);
    expect(queued).toHaveLength(4);
    expect(queued.some((q) => q.escalate)).toBe(false);
  });

  it('past 24 hours: cancel, keep polling until it ends, store the succeeded results', async () => {
    const { batchClient, state, queued, store, usageStore, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a', 'b'), MONDAY);
    // Just under 24 h: still waiting.
    expect(await b.poll(new Date(MONDAY.getTime() + BATCH_MAX_AGE_MS))).toBe(0);
    expect(batchClient.cancelled).toHaveLength(0);
    // Past it: cancel (a failing cancel changes nothing) and keep waiting; nothing falls back yet.
    batchClient.failCancel = true;
    const t1 = new Date(MONDAY.getTime() + BATCH_MAX_AGE_MS + 1);
    expect(await b.poll(t1)).toBe(0);
    expect([...state.batches.values()][0]).toMatchObject({ status: 'canceling', canceledAt: t1 });
    expect(queued).toHaveLength(0);
    batchClient.failCancel = false;
    // Still canceling within the grace: no second cancel, no fallback.
    expect(await b.poll(new Date(t1.getTime() + 60_000))).toBe(0);
    expect(batchClient.cancelled).toHaveLength(0);
    // The provider ends it: a succeeded result is stored (and billed), the cancelled one falls back.
    batchClient.status = 'ended';
    const [a, bb] = idsOf(batchClient);
    batchClient.resultList = [
      succeeded(a!, JSON.stringify(WEEKLY)),
      { customId: bb!, type: 'canceled' },
    ];
    expect(await b.poll(new Date(t1.getTime() + 120_000))).toBe(1);
    expect(store.reports.size).toBe(1);
    expect(usageStore.rows).toHaveLength(1);
    expect(queued.map((q) => q.siteId)).toEqual(['s-b']);
    expect([...state.batches.values()][0]!.status).toBe('processed');
  });

  it('a canceled batch that does not end within an hour is given up on: every item falls back', async () => {
    const { batchClient, state, queued, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a', 'b'), MONDAY);
    const t1 = new Date(MONDAY.getTime() + BATCH_MAX_AGE_MS + 1);
    await b.poll(t1);
    expect(batchClient.cancelled).toEqual(['msgbatch_1']);
    expect(await b.poll(new Date(t1.getTime() + BATCH_CANCEL_GRACE_MS - 1))).toBe(0);
    expect(await b.poll(new Date(t1.getTime() + BATCH_CANCEL_GRACE_MS))).toBe(1);
    expect([...state.batches.values()][0]).toMatchObject({
      status: 'expired',
      error: 'not_ended_after_cancel',
    });
    expect(queued.map((q) => q.siteId).sort()).toEqual(['s-a', 's-b']);
    expect(batchClient.resultsRead).toBe(0);
    expect(await b.poll(new Date(t1.getTime() + 2 * BATCH_MAX_AGE_MS))).toBe(0);
    expect(queued).toHaveLength(2);
  });

  it('one item that keeps failing does not block the others; the third poll gives up on it', async () => {
    const { batchClient, state, queued, store, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a', 'b'), MONDAY);
    const [a, bb] = idsOf(batchClient);
    batchClient.status = 'ended';
    batchClient.resultList = [
      succeeded(a!, JSON.stringify(WEEKLY)),
      succeeded(bb!, JSON.stringify(WEEKLY)),
    ];
    const save = store.saveWeeklyReport.bind(store);
    store.saveWeeklyReport = (tenantId, siteId, week, record) =>
      siteId === 's-a'
        ? Promise.reject(new Error('db down'))
        : save(tenantId, siteId, week, record);
    expect(await b.poll(MONDAY)).toBe(0); // b stored, a still open
    expect(store.reports.has(`t-b/s-b/${WEEK}`)).toBe(true);
    expect(state.rows.map((r) => [r.siteId, r.state, r.failures])).toEqual([
      ['s-a', 'submitted', 1],
      ['s-b', 'stored', 0],
    ]);
    expect(await b.poll(MONDAY)).toBe(0);
    expect(queued).toHaveLength(0);
    expect(ITEM_MAX_FAILURES).toBe(3);
    expect(await b.poll(MONDAY)).toBe(1); // third in a row: fallback, batch processed
    expect(queued.map((q) => q.siteId)).toEqual(['s-a']);
    expect(state.rows[0]!.state).toBe('fallback');
  });

  it('an ended batch with open items is force-resolved 24 h after ending', async () => {
    const { batchClient, state, queued, store, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a'), MONDAY);
    batchClient.status = 'ended';
    batchClient.resultList = [succeeded(idsOf(batchClient)[0]!, JSON.stringify(WEEKLY))];
    store.saveWeeklyReport = () => Promise.reject(new Error('db down'));
    expect(await b.poll(MONDAY)).toBe(0);
    expect([...state.batches.values()][0]!.status).toBe('ended');
    expect(await b.poll(new Date(MONDAY.getTime() + BATCH_RESOLVE_MAX_MS + 1))).toBe(1);
    expect([...state.batches.values()][0]!.status).toBe('processed');
    expect(queued.map((q) => q.siteId)).toEqual(['s-a']);
  });

  it('cancels with the provider id when the 24 hours pass', async () => {
    const { batchClient, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a'), MONDAY);
    await b.poll(new Date(MONDAY.getTime() + BATCH_MAX_AGE_MS + 1));
    expect(batchClient.cancelled).toEqual(['msgbatch_1']);
  });

  it('a batch row that never got a provider id is given up on after a grace period', async () => {
    const { state, queued, batch } = setup();
    const id = await state.create('weekly_report', WEEK, 1, MONDAY);
    await state.addBatchItems('t-a', id, [{ siteId: 's-a', weekStart: WEEK }]);
    const b = batch();
    expect(await b.poll(new Date(MONDAY.getTime() + 60_000))).toBe(0);
    expect(await b.poll(new Date(MONDAY.getTime() + 31 * 60_000))).toBe(1);
    expect(state.batches.get(id)).toMatchObject({ status: 'failed', error: 'submit_interrupted' });
    expect(queued).toHaveLength(1);
  });

  it('only the batch fact checks flag turns the checks on', async () => {
    const { batchClient, store, batch, sites } = setup();
    const b = batch(false);
    await b.submit(sites('a'), MONDAY);
    batchClient.status = 'ended';
    const odd = { ...WEEKLY, equipment: [{ name: 'Camara Inexistente 9', line: 'ok' }] };
    batchClient.resultList = [succeeded(idsOf(batchClient)[0]!, JSON.stringify(odd))];
    await b.poll(MONDAY);
    expect(store.reports.size).toBe(1);
  });
});

describe('weekly batch: tenant isolation', () => {
  it('every tenant-owned read and write carries the tenant of its own item', async () => {
    const { batchClient, state, store, batch, sites } = setup();
    const b = batch();
    await b.submit(sites('a', 'b'), MONDAY);
    const [a, bb] = idsOf(batchClient);
    batchClient.status = 'ended';
    batchClient.resultList = [
      succeeded(a!, JSON.stringify(WEEKLY)),
      succeeded(bb!, JSON.stringify(WEEKLY)),
    ];
    await b.poll(MONDAY);
    // Each report is stored under its own tenant and site, never under the other's.
    expect([...store.reports.keys()].sort()).toEqual([`t-a/s-a/${WEEK}`, `t-b/s-b/${WEEK}`]);
    expect(state.rows.find((r) => r.id === a)!).toMatchObject({ tenantId: 't-a', state: 'stored' });
    expect(state.rows.find((r) => r.id === bb)!).toMatchObject({
      tenantId: 't-b',
      state: 'stored',
    });
    // A state change under the other tenant's id touches nothing.
    await state.setBatchItemState('t-b', a!, 'fallback');
    expect(state.rows.find((r) => r.id === a)!.state).toBe('stored');
    // A tenant's report does not make another tenant's site look done.
    expect(await store.weeklyReportExists('t-a', 's-b', WEEK)).toBe(false);
  });
});

describe('weekly sweep with batches', () => {
  function jobsWith(over: { batchSubmit?: boolean; withBatch?: boolean } = {}) {
    const s = setup();
    s.store.sites = [{ id: 's-a', tenantId: 't-a', timezone: 'America/Sao_Paulo' }];
    const options =
      over.withBatch === false
        ? {}
        : {
            batch: s.batch(),
            ...(over.batchSubmit === undefined ? {} : { batchSubmit: over.batchSubmit }),
          };
    const jobs = new AiJobs(s.store, s.runner, DEFAULT_TASK_MODELS, s.mail, s.queue, options);
    return { ...s, jobs };
  }

  it('submits the due sites as a batch instead of queueing a job each', async () => {
    const { jobs, batchClient, queued } = jobsWith();
    expect(await jobs.weeklySweep(MONDAY)).toBe(1);
    expect(batchClient.submitted).toHaveLength(1);
    expect(queued).toHaveLength(0);
  });

  it('AI_WEEKLY_BATCH=off (and fixture mode, which has no batch) queue one job per site, as before', async () => {
    for (const over of [{ batchSubmit: false }, { withBatch: false }]) {
      const { jobs, batchClient, queued } = jobsWith(over);
      expect(await jobs.weeklySweep(MONDAY)).toBe(1);
      expect(batchClient.submitted).toHaveLength(0);
      expect(queued).toEqual([{ tenantId: 't-a', siteId: 's-a', weekStart: WEEK }]);
    }
  });

  it('keeps polling in-flight batches when new submissions are off', async () => {
    const { jobs, batchClient, store } = jobsWith({ batchSubmit: true });
    await jobs.weeklySweep(MONDAY);
    batchClient.status = 'ended';
    batchClient.resultList = [succeeded(idsOf(batchClient)[0]!, JSON.stringify(WEEKLY))];
    expect(await jobs.pollBatches(MONDAY)).toBe(1);
    expect(store.reports.size).toBe(1);
    expect(await jobsWith({ withBatch: false }).jobs.pollBatches(MONDAY)).toBe(0);
  });
});

describe('batch pricing', () => {
  const u = {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: 1_000_000,
  };

  it('halves input, output, cache write and cache read', () => {
    expect(BATCH_DISCOUNT).toBe(0.5);
    // sonnet 5.5: 2 + 10 + 0.2 + 2 x 1.25 = 14.7
    const full = estimateCostUsd(SONNET, u);
    expect(full).toBeCloseTo(14.7, 6);
    expect(estimateCostUsd(SONNET, u, undefined, { batch: true })).toBeCloseTo(7.35, 6);
    for (const part of [
      { ...u, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, // input only
      { ...u, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, // output only
      { ...u, inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0 }, // cache read only
      { ...u, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }, // cache write only
    ]) {
      expect(estimateCostUsd(SONNET, part, undefined, { batch: true })).toBeCloseTo(
        estimateCostUsd(SONNET, part) / 2,
        9,
      );
    }
  });

  it('an unpriced model is still billed at the dearest price, discounted; fixtures stay free', () => {
    const warns: string[] = [];
    const full = estimateCostUsd('mystery-1', u, (m) => warns.push(m));
    expect(estimateCostUsd('mystery-1', u, (m) => warns.push(m), { batch: true })).toBeCloseTo(
      full / 2,
      9,
    );
    expect(estimateCostUsd('fixture', u, undefined, { batch: true })).toBe(0);
  });

  it('the budget gate counts the discounted cost of a batch call', async () => {
    const { batchClient, usageStore, runner, batch, sites } = setup(10);
    const b = batch();
    await b.submit(sites('a'), MONDAY);
    batchClient.status = 'ended';
    batchClient.resultList = [succeeded(idsOf(batchClient)[0]!, JSON.stringify(WEEKLY))];
    await b.poll(MONDAY);
    // The recorded $7 (not $14) is what the tenant's month shows...
    expect(await usageStore.monthSpendUsd('t-a')).toBeCloseTo(7, 6);
    // ...so a $10 budget still has room; at full price ($14) it would not.
    const prepared = await runner.prepare(
      't-a',
      'weekly_report',
      (l) =>
        l === 0
          ? weeklyRequest(
              {
                site: { name: 'S', timezone: 'UTC' },
                weekStart: WEEK,
                weekEnd: WEEK,
                devices: [DEVICE],
              },
              0,
            )
          : null,
      MONDAY,
    );
    expect(prepared.status).toBe('ready');
  });
});

describe('weekly text parsing', () => {
  it('accepts the schema shape only', () => {
    expect(parseWeeklyText(JSON.stringify(WEEKLY))).toEqual(WEEKLY);
    expect(parseWeeklyText('{"summary":""}')).toBeNull();
    expect(parseWeeklyText('```json\n{}\n```')).toBeNull();
    expect(parseWeeklyText('')).toBeNull();
  });
});

describe('AnthropicBatchClient (fake SDK)', () => {
  function fakeSdk() {
    const calls: { create: unknown[]; cancel: string[] } = { create: [], cancel: [] };
    let status = 'in_progress';
    const sdk: BatchSdkLike = {
      messages: {
        batches: {
          create: (p) => (calls.create.push(p), Promise.resolve({ id: 'msgbatch_x' })),
          retrieve: () => Promise.resolve({ processing_status: status }),
          results: () =>
            Promise.resolve(
              (async function* () {
                yield {
                  custom_id: 'i1',
                  result: {
                    type: 'succeeded',
                    message: {
                      model: SONNET,
                      stop_reason: 'end_turn',
                      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
                      content: [
                        { type: 'thinking' },
                        { type: 'text', text: '{"a":' },
                        { type: 'text', text: '1}' },
                      ],
                    },
                  },
                };
                yield { custom_id: 'i2', result: { type: 'errored' } };
                yield { custom_id: 'i3', result: { type: 'expired' } };
                yield { custom_id: 'i4', result: { type: 'canceled' } };
              })(),
            ),
          cancel: (id) => (calls.cancel.push(id), Promise.resolve({})),
        },
      },
    };
    return { sdk, calls, setStatus: (s: string) => (status = s) };
  }

  it('creates one batch with a request per item, maps statuses and results', async () => {
    const { sdk, calls, setStatus } = fakeSdk();
    const client = new AnthropicBatchClient(sdk);
    const req = weeklyRequest(
      { site: { name: 'S', timezone: 'UTC' }, weekStart: WEEK, weekEnd: WEEK, devices: [DEVICE] },
      0,
    )!;
    expect(
      await client.submit('weekly_report', SONNET, [{ customId: 'i1', request: req }]),
    ).toEqual({
      providerBatchId: 'msgbatch_x',
    });
    const sent = calls.create[0] as {
      requests: { custom_id: string; params: { model: string } }[];
    };
    expect(sent.requests).toHaveLength(1);
    expect(sent.requests[0]).toMatchObject({ custom_id: 'i1', params: { model: SONNET } });

    expect(await client.retrieve('msgbatch_x')).toEqual({ status: 'in_progress' });
    setStatus('ended');
    expect(await client.retrieve('msgbatch_x')).toEqual({ status: 'ended' });
    setStatus('canceling');
    expect(await client.retrieve('msgbatch_x')).toEqual({ status: 'canceling' });

    const out = [];
    for await (const r of client.results('msgbatch_x')) out.push(r);
    expect(out).toEqual([
      {
        customId: 'i1',
        type: 'succeeded',
        text: '{"a":1}',
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 0 },
        model: SONNET,
        stopReason: 'end_turn',
      },
      { customId: 'i2', type: 'errored' },
      { customId: 'i3', type: 'expired' },
      { customId: 'i4', type: 'canceled' },
    ]);
    await client.cancel('msgbatch_x');
    expect(calls.cancel).toEqual(['msgbatch_x']);
  });
});

describe('platform usage report', () => {
  it('exposes batch call counts additively (old payloads still parse, defaulting to 0)', () => {
    const old = AiUsageReportSchema.parse({ rows: [], byModel: [], escalations: 0 });
    expect(old.batchCalls).toBe(0);
    const row = {
      tenantId: 't',
      tenantName: 'T',
      month: '2026-12',
      task: 'weekly_report',
      calls: 2,
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0.1,
      escalatedCalls: 0,
      batchCalls: 2,
    };
    expect(AiUsageReportSchema.parse({ rows: [row], batchCalls: 2 }).rows[0]!.batchCalls).toBe(2);
  });
});
