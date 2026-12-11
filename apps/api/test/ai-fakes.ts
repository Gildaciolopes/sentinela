import { z } from 'zod';
import type { AiClient, AiRequest, AiResult, AiTask, AiTokenUsage } from '../src/ai/client.js';
import type {
  AiRowStatus,
  AiStore,
  DiagnosisRecord,
  HelpStore,
  SiteRef,
  WeeklyRecord,
} from '../src/ai/jobs.js';
import type { UsageRecord, UsageStore } from '../src/ai/runner.js';
import type {
  DeviceCtx,
  DiagnosisTrigger,
  HelpCtx,
  SiteCtx,
  WeeklyCtx,
} from '../src/ai/context.js';
import type { QuestionOutput, WeeklyReportOutput } from '@sentinela/schemas';

export const usage = (over: Partial<AiTokenUsage> = {}): AiTokenUsage => ({
  inputTokens: 1000,
  outputTokens: 500,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ...over,
});

/** A scripted client: counts tokens from a function, answers from a queue of results or errors. */
export class ScriptedClient implements AiClient {
  readonly mode = 'live' as const;
  readonly calls: { task: AiTask; request: AiRequest<unknown>; model: string }[] = [];
  readonly counted: AiRequest<unknown>[] = [];
  /** The model each count_tokens call was made for. */
  readonly countedModels: string[] = [];
  results: (AiResult<unknown> | Error)[] = [];
  tokens: (r: AiRequest<unknown>) => number = () => 1000;

  countTokens(request: AiRequest<unknown>, model: string): Promise<number> {
    this.counted.push(request);
    this.countedModels.push(model);
    return Promise.resolve(this.tokens(request));
  }

  parseStructured<T>(task: AiTask, request: AiRequest<T>, model: string): Promise<AiResult<T>> {
    this.calls.push({ task, request: request as AiRequest<unknown>, model });
    const next = this.results.shift();
    if (!next) throw new Error('no scripted result');
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(next as AiResult<T>);
  }
}

export const okResult = <T>(output: T, over: Partial<AiResult<T>> = {}): AiResult<T> => ({
  output,
  usage: usage(),
  model: 'claude-opus-5-5',
  stopReason: 'end_turn',
  ...over,
});

export class MemoryUsage implements UsageStore {
  rows: UsageRecord[] = [];
  spend = 0;
  monthSpendUsd(tenantId: string): Promise<number> {
    return Promise.resolve(
      this.spend +
        this.rows.filter((r) => r.tenantId === tenantId).reduce((s, r) => s + r.costUsd, 0),
    );
  }
  record(row: UsageRecord): Promise<void> {
    // Like the unique jobKey of the table: the same job records once.
    if (row.jobKey && this.rows.some((r) => r.jobKey === row.jobKey)) return Promise.resolve();
    this.rows.push(row);
    return Promise.resolve();
  }
}

export const SITE: SiteCtx = { name: 'Padaria Centro', timezone: 'America/Sao_Paulo' };
export const DEVICE: DeviceCtx = {
  name: 'Freezer 2',
  probeCount: 1,
  hasDoor: true,
  fwVersion: '0.9.0',
  limits: [{ probe: 0, highC: -15, lowC: -25 }],
  daily: [{ day: '2026-12-09', probe: 0, minC: -20, avgC: -19, maxC: -18, readings: 1440 }],
  events: [],
  alarms: [],
};
export const TRIGGER: DiagnosisTrigger = {
  code: 'ANOMALY',
  channel: 1,
  openedAt: new Date('2026-12-10T14:00:00Z'),
  peakValue: 7,
  threshold: 4,
};

export class MemoryAiStore implements AiStore, HelpStore {
  diagnoses = new Map<string, DiagnosisRecord>();
  reports = new Map<string, WeeklyReportOutput>();
  /** Weeks stored without output (failed, refused, over budget). */
  unavailable = new Map<string, { status: AiRowStatus; failureReason: string | null }>();
  /** Fact-check warnings stored with an ok report (final model, advisory). */
  warnings = new Map<string, string>();
  questions = new Map<string, { id: string; deviceId: string; question: string; status: string }>();
  finished: { id: string; status: string; answer: QuestionOutput | null; reason: string | null }[] =
    [];
  helps = new Map<
    string,
    { id: string; question: string; status: string; quote: HelpCtx['quote'] }
  >();
  finishedHelp: {
    id: string;
    status: string;
    answer: QuestionOutput | null;
    reason: string | null;
  }[] = [];
  trigger: DiagnosisTrigger = TRIGGER;
  sites: SiteRef[] = [];
  devices: DeviceCtx[] = [DEVICE];
  contextLoaded = 0;

  diagnosisContext(tenantId: string, alarmId: string) {
    void tenantId;
    void alarmId;
    this.contextLoaded += 1;
    return Promise.resolve({ trigger: this.trigger, site: SITE, device: DEVICE });
  }
  saveDiagnosis(tenantId: string, alarmId: string, record: DiagnosisRecord): Promise<boolean> {
    const key = `${tenantId}/${alarmId}`;
    if (this.diagnoses.has(key)) return Promise.resolve(false);
    this.diagnoses.set(key, record);
    return Promise.resolve(true);
  }
  allSites(): Promise<SiteRef[]> {
    return Promise.resolve(this.sites);
  }
  weeklyReportExists(tenantId: string, siteId: string, weekStart: string): Promise<boolean> {
    const key = `${tenantId}/${siteId}/${weekStart}`;
    return Promise.resolve(this.reports.has(key) || this.unavailable.has(key));
  }
  weeklyReportRef(tenantId: string, siteId: string, weekStart: string) {
    const key = `${tenantId}/${siteId}/${weekStart}`;
    if (this.reports.has(key))
      return Promise.resolve({ id: `report-${key}`, status: 'ok' as const });
    const u = this.unavailable.get(key);
    return Promise.resolve(u ? { id: `report-${key}`, status: u.status } : null);
  }
  weeklyContext(tenantId: string, siteId: string, weekStart: string): Promise<WeeklyCtx | null> {
    void tenantId;
    void siteId;
    return Promise.resolve({ site: SITE, weekStart, weekEnd: '2026-12-08', devices: this.devices });
  }
  saveWeeklyReport(
    tenantId: string,
    siteId: string,
    weekStart: string,
    record: WeeklyRecord,
  ): Promise<string | null> {
    const key = `${tenantId}/${siteId}/${weekStart}`;
    if (this.reports.has(key) || this.unavailable.has(key)) return Promise.resolve(null);
    if (record.status === 'ok') {
      this.reports.set(key, record.output);
      if (record.factCheckWarning) this.warnings.set(key, record.factCheckWarning);
    } else
      this.unavailable.set(key, { status: record.status, failureReason: record.failureReason });
    return Promise.resolve(`report-${key}`);
  }
  question(tenantId: string, id: string) {
    void tenantId;
    return Promise.resolve(this.questions.get(id) ?? null);
  }
  questionContext() {
    return Promise.resolve({ site: SITE, device: DEVICE });
  }
  helpRequest(tenantId: string, id: string) {
    void tenantId;
    return Promise.resolve(this.helps.get(id) ?? null);
  }
  helpPricing(): Promise<Pick<HelpCtx, 'tiers' | 'illustrative'>> {
    return Promise.resolve({
      illustrative: true,
      tiers: [
        { from: 1, to: 5, unitCents: 4900 },
        { from: 6, to: null, unitCents: 3900 },
      ],
    });
  }
  finishHelp(
    tenantId: string,
    id: string,
    status: 'answered' | 'failed' | 'budget_exceeded',
    answer: QuestionOutput | null,
    reason: string | null,
  ): Promise<void> {
    void tenantId;
    this.finishedHelp.push({ id, status, answer, reason });
    const h = this.helps.get(id);
    if (h) h.status = status;
    return Promise.resolve();
  }
  finishQuestion(
    tenantId: string,
    id: string,
    status: 'answered' | 'failed' | 'budget_exceeded',
    answer: QuestionOutput | null,
    reason: string | null,
  ): Promise<void> {
    void tenantId;
    this.finished.push({ id, status, answer, reason });
    const q = this.questions.get(id);
    if (q) q.status = status;
    return Promise.resolve();
  }
}

export const AnyOut = z.object({}).passthrough();
