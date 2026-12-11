import { describe, expect, it } from 'vitest';
import type { DiagnosisOutput, QuestionOutput, WeeklyReportOutput } from '@sentinela/schemas';
import { AiFatalError, AiRetryableError } from '../src/ai/client.js';
import { AiJobs, type WeeklyMailPlanner } from '../src/ai/jobs.js';
import { DEFAULT_TASK_MODELS } from '../src/ai/routing.js';
import { AiRunner } from '../src/ai/runner.js';
import { weekRange, weekWindow } from '../src/ai/week.js';
import { MemoryAiStore, MemoryUsage, okResult, ScriptedClient } from './ai-fakes.js';

const quiet = { log: () => undefined, warn: () => undefined };
const DIAG: DiagnosisOutput = {
  causeCategory: 'fan_or_bearing',
  likelyCause: 'Rolamento do compressor com desgaste.',
  urgency: 'medium',
  recommendedAction: 'Chamar um técnico para inspecionar o Freezer 2.',
  confidence: 0.6,
  evidence: ['vibração acima do limite'],
};
const WEEKLY: WeeklyReportOutput = {
  summary: 'Semana tranquila.',
  highlights: [],
  risks: [],
  actions: [],
  equipment: [{ name: 'Freezer 2', line: 'ok' }],
};
const ANSWER: QuestionOutput = {
  answer: 'Sim, dentro da faixa.',
  confidence: 0.7,
  usedData: ['7 dias'],
};

function setup(budget = 5) {
  const client = new ScriptedClient();
  const store = new MemoryAiStore();
  const usage = new MemoryUsage();
  const planned: string[] = [];
  const queued: unknown[] = [];
  const mail: WeeklyMailPlanner = {
    plan: (tenantId, siteId, reportId) => {
      planned.push(`${tenantId}/${siteId}/${reportId}`);
      return Promise.resolve(2);
    },
  };
  const jobs = new AiJobs(
    store,
    new AiRunner(client, usage, budget, quiet),
    DEFAULT_TASK_MODELS,
    mail,
    {
      enqueueWeekly: (j) => (queued.push(j), Promise.resolve()),
    },
  );
  return { client, store, usage, jobs, planned, queued };
}

describe('diagnose', () => {
  it('stores an ok diagnosis with the model output', async () => {
    const { client, store, jobs } = setup();
    client.results = [okResult(DIAG)];
    expect(await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false)).toBe('ok');
    expect(store.diagnoses.get('t1/a1')).toMatchObject({
      status: 'ok',
      output: DIAG,
      model: 'claude-opus-5-5',
    });
  });

  it('is deduped by the alarm: a second run calls the model but stores nothing new', async () => {
    const { client, store, jobs } = setup();
    client.results = [okResult(DIAG), okResult({ ...DIAG, urgency: 'high' })];
    await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false);
    expect(await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false)).toBe('exists');
    expect(store.diagnoses.get('t1/a1')!.output!.urgency).toBe('medium');
  });

  it('skips codes that get no diagnosis', async () => {
    const { client, store, jobs } = setup();
    store.trigger = { ...store.trigger, code: 'DOOR_OPEN' };
    expect(await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false)).toBe('skipped');
    expect(client.calls).toHaveLength(0);
    expect(store.diagnoses.size).toBe(0);
  });

  it.each(['ANOMALY', 'TEMP_HIGH', 'TEMP_LOW', 'POWER_LOSS'] as const)(
    'diagnoses %s',
    async (code) => {
      const { client, store, jobs } = setup();
      store.trigger = { ...store.trigger, code };
      client.results = [okResult(DIAG)];
      expect(await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false)).toBe('ok');
    },
  );

  it('a refusal is stored as refused with a reason, never retried', async () => {
    const { client, store, jobs } = setup();
    client.results = [okResult(null, { stopReason: 'refusal' })];
    expect(await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false)).toBe('refused');
    expect(store.diagnoses.get('t1/a1')).toMatchObject({
      status: 'refused',
      failureReason: 'model_refused',
      output: null,
    });
  });

  it('over budget: stored as budget_exceeded without calling the model', async () => {
    const { client, store, jobs } = setup(0);
    expect(await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false)).toBe('budget_exceeded');
    expect(client.calls).toHaveLength(0);
    expect(store.diagnoses.get('t1/a1')!.status).toBe('budget_exceeded');
  });

  it('a transient error is rethrown for the queue to retry, and stored as failed on the last attempt', async () => {
    const { client, store, jobs } = setup();
    // 529 is tried once more on the next model up; when that fails too, the queue retries.
    client.results = [
      new AiRetryableError('overloaded', 529),
      new AiRetryableError('overloaded', 529),
    ];
    await expect(jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false)).rejects.toBeInstanceOf(
      AiRetryableError,
    );
    expect(store.diagnoses.size).toBe(0);
    client.results = [
      new AiRetryableError('overloaded', 529),
      new AiRetryableError('overloaded', 529),
    ];
    expect(await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, true)).toBe('failed');
    expect(store.diagnoses.get('t1/a1')).toMatchObject({
      status: 'failed',
      failureReason: 'provider_unavailable',
      model: 'claude-haiku-5-5',
      escalated: false,
    });
  });

  it('stores the model that gave the final answer and whether it was escalated', async () => {
    const { client, store, jobs } = setup();
    client.results = [
      okResult(null, { model: 'claude-haiku-5-5' }),
      okResult(DIAG, { model: 'claude-sonnet-5-5' }),
    ];
    expect(await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false)).toBe('ok');
    expect(store.diagnoses.get('t1/a1')).toMatchObject({
      status: 'ok',
      output: DIAG,
      model: 'claude-sonnet-5-5',
      escalated: true,
    });
  });

  it('a fatal error (bad request, authentication) fails at once without retry', async () => {
    const { client, store, jobs } = setup();
    client.results = [new AiFatalError('invalid key', 401)];
    expect(await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false)).toBe('failed');
    expect(store.diagnoses.get('t1/a1')).toMatchObject({
      status: 'failed',
      failureReason: 'api_error_401',
    });
  });
});

describe('answer-question', () => {
  const q = { id: 'q1', deviceId: 'd1', question: 'A temperatura está normal?', status: 'pending' };

  it('answers and finishes the question', async () => {
    const { client, store, jobs } = setup();
    store.questions.set('q1', { ...q });
    client.results = [okResult(ANSWER)];
    expect(await jobs.answer({ tenantId: 't1', questionId: 'q1' }, false)).toBe('ok');
    expect(store.finished).toEqual([
      { id: 'q1', status: 'answered', answer: ANSWER, reason: null },
    ]);
    expect(client.calls[0]!.task).toBe('question');
  });

  it('does nothing for a question that is not pending any more (retry after success)', async () => {
    const { client, store, jobs } = setup();
    store.questions.set('q1', { ...q, status: 'answered' });
    expect(await jobs.answer({ tenantId: 't1', questionId: 'q1' }, false)).toBe('noop');
    expect(client.calls).toHaveLength(0);
  });

  it('over budget: the question ends budget_exceeded', async () => {
    const { store, jobs } = setup(0);
    store.questions.set('q1', { ...q });
    await jobs.answer({ tenantId: 't1', questionId: 'q1' }, false);
    expect(store.finished[0]).toMatchObject({ status: 'budget_exceeded' });
  });

  it('a failure ends the question failed with a reason', async () => {
    const { client, store, jobs } = setup();
    store.questions.set('q1', { ...q });
    client.results = [okResult(null), okResult(null)]; // the escalated call fails too
    await jobs.answer({ tenantId: 't1', questionId: 'q1' }, false);
    expect(store.finished[0]).toMatchObject({ status: 'failed', reason: 'unparseable_output' });
  });
});

describe('checkout help', () => {
  const h = {
    id: 'h1',
    question: 'Quanto custa para 8 dispositivos?',
    status: 'pending',
    quote: null,
  };
  const job = { tenantId: 't1', helpId: 'h1' };

  it('answers with the price list and the question in the user message, task help', async () => {
    const { client, store, jobs } = setup();
    store.helps.set('h1', { ...h });
    client.results = [okResult({ answer: 'R$ 362,00.', confidence: 0.9, usedData: ['faixas'] })];
    expect(await jobs.help(job, false)).toBe('ok');
    expect(store.finishedHelp[0]).toMatchObject({ id: 'h1', status: 'answered' });
    const call = client.calls[0]!;
    expect(call.task).toBe('help');
    expect(call.request.user).toContain('dispositivos 1 a 5: R$ 49,00');
    expect(call.request.user).toContain('dispositivos 6 em diante: R$ 39,00');
    expect(call.request.user).toContain('Quanto custa para 8 dispositivos?');
    // the stable system prompt holds the product facts but no price or question
    expect(call.request.system).toContain('FATOS DO PRODUTO');
    expect(call.request.system).not.toContain('R$ 49');
  });

  it('a question that is not pending is left alone', async () => {
    const { client, store, jobs } = setup();
    store.helps.set('h1', { ...h, status: 'answered' });
    expect(await jobs.help(job, false)).toBe('noop');
    expect(client.calls).toHaveLength(0);
  });

  it('over budget: the question ends budget_exceeded', async () => {
    const { store, jobs } = setup(0);
    store.helps.set('h1', { ...h });
    await jobs.help(job, false);
    expect(store.finishedHelp[0]).toMatchObject({ status: 'budget_exceeded' });
  });
});

describe('weekly report', () => {
  const job = { tenantId: 't1', siteId: 's1', weekStart: '2026-11-30' };

  it('creates the report once, then plans the e-mails', async () => {
    const { client, store, jobs, planned } = setup();
    client.results = [okResult(WEEKLY)];
    expect(await jobs.weeklySite(job, false)).toBe('ok');
    expect(store.reports.size).toBe(1);
    expect(planned).toEqual(['t1/s1/report-t1/s1/2026-11-30']);
    expect(await jobs.weeklySite(job, false)).toBe('exists');
    expect(client.calls).toHaveLength(1);
    // Planning runs again for the stored report (idempotent in the real planner): same report.
    expect(new Set(planned).size).toBe(1);
  });

  it('a site without devices gets no report and no call', async () => {
    const { client, store, jobs } = setup();
    store.devices = [];
    expect(await jobs.weeklySite(job, false)).toBe('empty');
    expect(client.calls).toHaveLength(0);
  });

  it('over budget: a budget_exceeded row, no report content, no mail', async () => {
    const { store, jobs, planned } = setup(0);
    expect(await jobs.weeklySite(job, false)).toBe('budget_exceeded');
    expect(store.reports.size).toBe(0);
    expect(store.unavailable.get('t1/s1/2026-11-30')).toEqual({
      status: 'budget_exceeded',
      failureReason: 'budget_exceeded',
    });
    expect(planned).toHaveLength(0);
    expect(await jobs.weeklySite(job, false)).toBe('exists'); // not retried by the same week
  });

  it('a refused or failed week is stored with its reason and never mailed', async () => {
    const a = setup();
    a.client.results = [okResult(null, { stopReason: 'refusal' })];
    expect(await a.jobs.weeklySite(job, false)).toBe('refused');
    expect(a.store.unavailable.get('t1/s1/2026-11-30')).toEqual({
      status: 'refused',
      failureReason: 'model_refused',
    });
    const b = setup();
    const down = () => [
      new AiRetryableError('overloaded', 529),
      new AiRetryableError('overloaded', 529),
    ];
    b.client.results = down();
    await expect(b.jobs.weeklySite(job, false)).rejects.toBeInstanceOf(AiRetryableError);
    expect(b.store.unavailable.size).toBe(0); // the queue retries first
    b.client.results = down();
    expect(await b.jobs.weeklySite(job, true)).toBe('failed');
    expect(b.store.unavailable.get('t1/s1/2026-11-30')).toEqual({
      status: 'failed',
      failureReason: 'provider_unavailable',
    });
    expect(b.planned).toHaveLength(0);
  });

  it('a retry after the e-mail planning failed sends the e-mails exactly once', async () => {
    const client = new ScriptedClient();
    const store = new MemoryAiStore();
    const sent = new Set<string>();
    let failNext = true;
    const mail: WeeklyMailPlanner = {
      plan: (tenantId, siteId, reportId) => {
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error('redis down'));
        }
        // The real planner is idempotent (unique notification keys): a Set stands in for it.
        sent.add(`${tenantId}/${siteId}/${reportId}`);
        return Promise.resolve(sent.size);
      },
    };
    const jobs = new AiJobs(
      store,
      new AiRunner(client, new MemoryUsage(), 5, quiet),
      DEFAULT_TASK_MODELS,
      mail,
      {
        enqueueWeekly: () => Promise.resolve(),
      },
    );
    client.results = [okResult(WEEKLY)];
    await expect(jobs.weeklySite(job, false)).rejects.toThrow('redis down');
    expect(store.reports.size).toBe(1); // the report was saved before planning failed
    expect(await jobs.weeklySite(job, false)).toBe('exists'); // the retry plans again
    expect([...sent]).toEqual(['t1/s1/report-t1/s1/2026-11-30']);
    expect(client.calls).toHaveLength(1); // and does not call the model again
    expect(await jobs.weeklySite(job, false)).toBe('exists');
    expect(sent.size).toBe(1);
  });

  it('records usage once per job id, even when the job runs twice', async () => {
    const { client, usage, jobs } = setup();
    client.results = [okResult(DIAG), okResult(DIAG), okResult(DIAG)];
    await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false);
    await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false);
    expect(client.calls).toHaveLength(2);
    expect(usage.rows).toHaveLength(1);
    expect(usage.rows[0]!.jobKey).toBe('diagnose-a1#0');
    // A real retry (the next BullMQ attempt) is a second billed call: recorded.
    await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false, 1);
    expect(usage.rows.map((r) => r.jobKey)).toEqual(['diagnose-a1#0', 'diagnose-a1#1']);
  });

  it('the sweep queues one job per eligible site without a report', async () => {
    const { store, jobs, queued } = setup();
    store.sites = [
      { id: 's-sp', tenantId: 't1', timezone: 'America/Sao_Paulo' },
      { id: 's-sp-done', tenantId: 't1', timezone: 'America/Sao_Paulo' },
      { id: 's-utc', tenantId: 't2', timezone: 'UTC' },
    ];
    store.reports.set('t1/s-sp-done/2026-12-07', WEEKLY);
    // Monday 2026-12-14 08:30 in Sao Paulo = 11:30 UTC (UTC site: 11:30, still inside 08-11 grace).
    const now = new Date('2026-12-14T11:30:00Z');
    expect(await jobs.weeklySweep(now)).toBe(2);
    expect(queued).toEqual([
      { tenantId: 't1', siteId: 's-sp', weekStart: '2026-12-07' },
      { tenantId: 't2', siteId: 's-utc', weekStart: '2026-12-07' },
    ]);
    expect(await jobs.weeklySweep(new Date('2026-12-15T11:30:00Z'))).toBe(0); // Tuesday
  });
});

describe('week window', () => {
  it('is eligible on Monday 08:00-11:59 site time and covers the previous Mon-Sun week', () => {
    const w = weekWindow(new Date('2026-12-14T11:05:00Z'), 'America/Sao_Paulo'); // 08:05 local
    expect(w).toMatchObject({ eligible: true, weekStart: '2026-12-07', weekEnd: '2026-12-14' });
    expect(w.start.toISOString()).toBe('2026-12-07T03:00:00.000Z');
    expect(w.end.toISOString()).toBe('2026-12-14T03:00:00.000Z');
  });

  it('is not eligible before 08:00, after 11:59, or on other days', () => {
    expect(weekWindow(new Date('2026-12-14T10:59:00Z'), 'America/Sao_Paulo').eligible).toBe(false); // 07:59
    expect(weekWindow(new Date('2026-12-14T15:00:00Z'), 'America/Sao_Paulo').eligible).toBe(false); // 12:00
    expect(weekWindow(new Date('2026-12-15T11:30:00Z'), 'America/Sao_Paulo').eligible).toBe(false);
  });

  it('uses the site zone, not UTC: Sunday 23:30 UTC is already Monday in Tokyo', () => {
    expect(weekWindow(new Date('2026-12-13T23:30:00Z'), 'Asia/Tokyo')).toMatchObject({
      eligible: true,
      weekStart: '2026-12-07',
    });
  });

  it('an unknown zone falls back to UTC; weekRange spans seven days', () => {
    expect(weekWindow(new Date('2026-12-14T09:00:00Z'), 'Not/AZone').eligible).toBe(true);
    const r = weekRange('2026-12-07', 'America/Sao_Paulo');
    expect(r.end.getTime() - r.start.getTime()).toBe(7 * 86_400_000);
  });
});
