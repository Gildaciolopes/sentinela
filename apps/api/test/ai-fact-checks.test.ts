import { describe, expect, it } from 'vitest';
import type { DiagnosisOutput, QuestionOutput, WeeklyReportOutput } from '@sentinela/schemas';
import { QuestionOutputSchema } from '@sentinela/schemas';
import type { DeviceCtx, HelpCtx, WeeklyCtx } from '../src/ai/context.js';
import {
  checkDiagnosis,
  checkHelp,
  checkQuestion,
  checkWeekly,
  FACT_CHECK_REASON,
} from '../src/ai/fact-checks.js';
import { AiJobs, type WeeklyMailPlanner } from '../src/ai/jobs.js';
import { DEFAULT_ROUTING, DEFAULT_TASK_MODELS } from '../src/ai/routing.js';
import { AiRunner } from '../src/ai/runner.js';
import {
  DEVICE,
  MemoryAiStore,
  MemoryUsage,
  okResult,
  ScriptedClient,
  SITE,
  TRIGGER,
} from './ai-fakes.js';

const quiet = { log: () => undefined, warn: () => undefined };
const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';

const DIAG: DiagnosisOutput = {
  causeCategory: 'power_supply',
  likelyCause: 'Queda de energia.',
  urgency: 'high',
  recommendedAction: 'Verificar o disjuntor.',
  confidence: 0.7,
  evidence: [],
};
const openAlarm = (code: 'TEMP_HIGH' | 'POWER_LOSS' | 'TEMP_LOW' | 'DOOR_OPEN' = 'TEMP_HIGH') => ({
  code,
  channel: 0,
  openedAt: new Date('2026-12-10T14:00:00Z'),
  closedAt: null,
  peakValue: -10,
  threshold: -15,
  acknowledged: false,
});

describe('checkDiagnosis', () => {
  const trigger = { ...TRIGGER, code: 'TEMP_HIGH' as const, channel: 0 };
  const device: DeviceCtx = { ...DEVICE, alarms: [openAlarm('TEMP_HIGH')] };

  it('passes a consistent urgency', () => {
    expect(checkDiagnosis(DIAG, trigger, device)).toBeNull();
    expect(checkDiagnosis({ ...DIAG, urgency: 'critical' }, trigger, device)).toBeNull();
  });

  it('fails "low" urgency while a stock-risk alarm is still open', () => {
    expect(checkDiagnosis({ ...DIAG, urgency: 'low' }, trigger, device)).toBe(
      'urgency_low_with_open_critical_alarm',
    );
    const power = { ...trigger, code: 'POWER_LOSS' as const };
    const d2: DeviceCtx = { ...DEVICE, alarms: [openAlarm('POWER_LOSS')] };
    expect(checkDiagnosis({ ...DIAG, urgency: 'low' }, power, d2)).not.toBeNull();
  });

  it('does not fail low urgency when the alarm is closed, of another channel, or not a stock-risk code', () => {
    const closed: DeviceCtx = {
      ...DEVICE,
      alarms: [{ ...openAlarm('TEMP_HIGH'), closedAt: new Date('2026-12-10T15:00:00Z') }],
    };
    expect(checkDiagnosis({ ...DIAG, urgency: 'low' }, trigger, closed)).toBeNull();
    const other: DeviceCtx = { ...DEVICE, alarms: [{ ...openAlarm('TEMP_HIGH'), channel: 1 }] };
    expect(checkDiagnosis({ ...DIAG, urgency: 'low' }, trigger, other)).toBeNull();
    expect(
      checkDiagnosis({ ...DIAG, urgency: 'low' }, { ...TRIGGER, code: 'ANOMALY' }, DEVICE),
    ).toBeNull();
  });
});

describe('checkWeekly', () => {
  const ctx: WeeklyCtx = {
    site: SITE,
    weekStart: '2026-12-07',
    weekEnd: '2026-12-14',
    devices: [DEVICE, { ...DEVICE, name: 'Câmara Fria 1', alarms: [] }],
  };
  const out = (over: Partial<WeeklyReportOutput> = {}): WeeklyReportOutput => ({
    summary: 'ok',
    highlights: [],
    risks: [],
    actions: [],
    equipment: [
      { name: 'Freezer 2', line: 'estável' },
      { name: 'Camara fria 1', line: 'estável' }, // accents and case are not compared
    ],
    ...over,
  });

  it('passes names of the site (accent, case and spacing insensitive)', () => {
    expect(checkWeekly(out(), ctx)).toBeNull();
    expect(
      checkWeekly(out({ equipment: [{ name: '  FREEZER   2 ', line: 'x' }] }), ctx),
    ).toBeNull();
    expect(
      checkWeekly(out({ risks: [{ equipment: '', risk: 'geral', urgency: 'low' }] }), ctx),
    ).toBeNull();
  });

  it('fails an equipment line for a device the site does not have', () => {
    expect(checkWeekly(out({ equipment: [{ name: 'Balcão 9', line: 'x' }] }), ctx)).toBe(
      'unknown_equipment',
    );
  });

  it('fails more lines than devices and a device listed twice', () => {
    const three = out({
      equipment: [
        { name: 'Freezer 2', line: 'a' },
        { name: 'Câmara Fria 1', line: 'b' },
        { name: 'Freezer 2', line: 'c' },
      ],
    });
    expect(checkWeekly(three, ctx)).toBe('more_equipment_than_devices');
    expect(
      checkWeekly(
        out({
          equipment: [
            { name: 'Freezer 2', line: 'a' },
            { name: 'freezer 2', line: 'b' },
          ],
        }),
        ctx,
      ),
    ).toBe('duplicate_equipment');
  });

  it('fails a risk about an unknown device', () => {
    expect(
      checkWeekly(out({ risks: [{ equipment: 'Forno', risk: 'x', urgency: 'low' }] }), ctx),
    ).toBe('unknown_risk_equipment');
  });

  it('a site-wide risk (empty name, "local", "geral", "todos os equipamentos", "site") is allowed', () => {
    for (const name of ['', '  ', 'Local', 'GERAL', 'Todos os equipamentos', 'site']) {
      expect(
        checkWeekly(out({ risks: [{ equipment: name, risk: 'x', urgency: 'medium' }] }), ctx),
      ).toBeNull();
    }
  });

  it('a high or critical risk needs a fact: an alarm in the week or a reading beyond the limits', () => {
    const urgent = out({
      equipment: [{ name: 'Freezer 2', line: 'x' }],
      risks: [{ equipment: 'Freezer 2', risk: 'x', urgency: 'critical' }],
    });
    expect(checkWeekly(urgent, ctx)).toBe('urgent_risk_without_facts');
    const withAlarm: WeeklyCtx = { ...ctx, devices: [{ ...DEVICE, alarms: [openAlarm()] }] };
    expect(checkWeekly(urgent, withAlarm)).toBeNull();
    const beyond: WeeklyCtx = {
      ...ctx,
      devices: [{ ...DEVICE, daily: [{ ...DEVICE.daily[0]!, maxC: -10 }] }], // limit highC is -15
    };
    expect(checkWeekly(urgent, beyond)).toBeNull();
    const below: WeeklyCtx = {
      ...ctx,
      devices: [{ ...DEVICE, daily: [{ ...DEVICE.daily[0]!, minC: -30 }] }], // lowC is -25
    };
    expect(checkWeekly(urgent, below)).toBeNull();
    // A medium risk needs no fact.
    expect(
      checkWeekly(out({ risks: [{ equipment: 'Freezer 2', risk: 'x', urgency: 'medium' }] }), ctx),
    ).toBeNull();
  });
});

describe('checkQuestion / checkHelp', () => {
  const answer = (usedData: string[]): QuestionOutput =>
    QuestionOutputSchema.parse({ answer: 'x', confidence: 0.5, usedData });
  const empty: DeviceCtx = { ...DEVICE, daily: [], events: [], alarms: [], limits: null };

  it('question: usedData must be empty when the device context had no data', () => {
    expect(checkQuestion(answer(['7 dias']), SITE, DEVICE)).toBeNull();
    expect(checkQuestion(answer([]), SITE, empty)).toBeNull();
    expect(checkQuestion(answer(['7 dias']), SITE, empty)).toBe('used_data_without_data');
    // Limits alone are data.
    expect(checkQuestion(answer(['limites']), SITE, { ...empty, limits: [] })).toBeNull();
  });

  it('help: usedData must be empty when there was neither a price list nor a configurator', () => {
    const none: HelpCtx = { tiers: [], illustrative: true, quote: null };
    const priced: HelpCtx = { ...none, tiers: [{ from: 1, to: null, unitCents: 4900 }] };
    expect(checkHelp(answer(['preços']), priced)).toBeNull();
    expect(checkHelp(answer([]), none)).toBeNull();
    expect(checkHelp(answer(['preços']), none)).toBe('used_data_without_data');
  });
});

describe('a failing check escalates once, then fails with reason fact_check', () => {
  function setup() {
    const client = new ScriptedClient();
    const store = new MemoryAiStore();
    const usage = new MemoryUsage();
    const planned: string[] = [];
    const mail: WeeklyMailPlanner = {
      plan: (t, s, r) => (planned.push(`${t}/${s}/${r}`), Promise.resolve(1)),
    };
    const jobs = new AiJobs(
      store,
      new AiRunner(client, usage, 5, quiet, DEFAULT_ROUTING),
      DEFAULT_TASK_MODELS,
      mail,
      { enqueueWeekly: () => Promise.resolve() },
      { factChecks: true },
    );
    return { client, store, usage, jobs, planned };
  }
  const bad: WeeklyReportOutput = {
    summary: 'x',
    highlights: [],
    risks: [],
    actions: [],
    equipment: [{ name: 'Balcão 9', line: 'x' }],
  };
  const good: WeeklyReportOutput = { ...bad, equipment: [{ name: 'Freezer 2', line: 'x' }] };
  const job = { tenantId: 't1', siteId: 's1', weekStart: '2026-12-07' };

  it('the escalated answer passes: stored from the bigger model, both calls recorded', async () => {
    const { client, store, usage, jobs, planned } = setup();
    client.results = [okResult(bad, { model: SONNET }), okResult(good, { model: OPUS })];
    expect(await jobs.weeklySite(job, false)).toBe('ok');
    expect(client.calls.map((c) => c.model)).toEqual([SONNET, OPUS]);
    expect(store.reports.get('t1/s1/2026-12-07')).toEqual(good);
    expect(usage.rows.map((r) => r.escalated)).toEqual([false, true]);
    expect(planned).toHaveLength(1);
  });

  it('the escalated answer fails too: advisory, the valid answer is kept with a warning and e-mailed', async () => {
    const { client, store, jobs, planned } = setup();
    client.results = [okResult(bad, { model: SONNET }), okResult(bad, { model: OPUS })];
    expect(await jobs.weeklySite(job, false)).toBe('ok');
    expect(client.calls).toHaveLength(2); // no third call
    expect(store.reports.get('t1/s1/2026-12-07')).toEqual(bad);
    expect(store.warnings.get('t1/s1/2026-12-07')).toBe(`${FACT_CHECK_REASON}:unknown_equipment`);
    expect(store.unavailable.size).toBe(0);
    expect(planned).toHaveLength(1);
  });

  it('a fallback job flagged escalate starts on the bigger model: one call', async () => {
    const { client, store, jobs } = setup();
    client.results = [okResult(good, { model: OPUS })];
    expect(await jobs.weeklySite({ ...job, escalate: true }, false)).toBe('ok');
    expect(client.calls.map((c) => c.model)).toEqual([OPUS]);
    expect(store.reports.get('t1/s1/2026-12-07')).toEqual(good);
  });

  it('diagnosis: a "low" urgency with the alarm still open is escalated', async () => {
    const { client, store, jobs } = setup();
    store.trigger = { ...TRIGGER, code: 'TEMP_HIGH', channel: 0 };
    // MemoryAiStore serves the shared DEVICE: give it an open alarm for this test.
    const original = DEVICE.alarms;
    DEVICE.alarms = [openAlarm('TEMP_HIGH')];
    try {
      client.results = [
        okResult({ ...DIAG, urgency: 'low' }, { model: HAIKU }),
        okResult({ ...DIAG, urgency: 'high' }, { model: SONNET }),
      ];
      expect(await jobs.diagnose({ tenantId: 't1', alarmId: 'a1' }, false)).toBe('ok');
      expect(client.calls.map((c) => c.model)).toEqual([HAIKU, SONNET]);
      expect(store.diagnoses.get('t1/a1')).toMatchObject({ escalated: true });
      expect(store.diagnoses.get('t1/a1')!.output!.urgency).toBe('high');
    } finally {
      DEVICE.alarms = original;
    }
  });

  it('checks are off unless the jobs are built with them (fixture mode)', async () => {
    const client = new ScriptedClient();
    const store = new MemoryAiStore();
    const jobs = new AiJobs(
      store,
      new AiRunner(client, new MemoryUsage(), 5, quiet, DEFAULT_ROUTING),
      DEFAULT_TASK_MODELS,
      { plan: () => Promise.resolve(0) },
      { enqueueWeekly: () => Promise.resolve() },
    );
    client.results = [okResult(bad, { model: SONNET })];
    expect(await jobs.weeklySite(job, false)).toBe('ok');
    expect(client.calls).toHaveLength(1);
  });

  it('with escalation off, a failing check is final (no second call)', async () => {
    const client = new ScriptedClient();
    const store = new MemoryAiStore();
    const jobs = new AiJobs(
      store,
      new AiRunner(client, new MemoryUsage(), 5, quiet, { ...DEFAULT_ROUTING, escalation: false }),
      DEFAULT_TASK_MODELS,
      { plan: () => Promise.resolve(0) },
      { enqueueWeekly: () => Promise.resolve() },
      { factChecks: true },
    );
    client.results = [okResult(bad, { model: SONNET })];
    expect(await jobs.weeklySite(job, false)).toBe('ok'); // advisory on the final model
    expect(client.calls).toHaveLength(1);
    expect(store.warnings.get('t1/s1/2026-12-07')).toMatch(FACT_CHECK_REASON);
  });
});
