import type { DiagnosisOutput, QuestionOutput, WeeklyReportOutput } from '@sentinela/schemas';
import {
  diagnosisRequest,
  questionRequest,
  weeklyRequest,
  type DeviceCtx,
  type DiagnosisTrigger,
  type SiteCtx,
  type WeeklyCtx,
} from './context.js';
import { AiFatalError, AiRetryableError } from './client.js';
import {
  DIAGNOSED_CODES,
  type DiagnoseJob,
  type QuestionJob,
  type WeeklySiteJob,
} from './queue.js';
import { fatalReason, type AiRunner, type RunOutcome } from './runner.js';
import { weekWindow } from './week.js';

export type AiRowStatus = 'ok' | 'failed' | 'refused' | 'budget_exceeded';

export interface DiagnosisRecord {
  status: AiRowStatus;
  failureReason: string | null;
  output: DiagnosisOutput | null;
  model: string;
}

export interface SiteRef {
  id: string;
  tenantId: string;
  timezone: string;
}

/** Storage the jobs need. The Prisma implementation scopes every call to the tenantId argument. */
export interface AiStore {
  diagnosisContext(
    tenantId: string,
    alarmId: string,
  ): Promise<{ trigger: DiagnosisTrigger; site: SiteCtx; device: DeviceCtx } | null>;
  /** Inserts the row unless the alarm already has one (the unique key decides). */
  saveDiagnosis(tenantId: string, alarmId: string, record: DiagnosisRecord): Promise<boolean>;

  allSites(): Promise<SiteRef[]>;
  weeklyReportExists(tenantId: string, siteId: string, weekStart: string): Promise<boolean>;
  weeklyContext(tenantId: string, siteId: string, weekStart: string): Promise<WeeklyCtx | null>;
  /** Inserts the report unless (site, week) has one; returns its id when it was created. */
  saveWeeklyReport(
    tenantId: string,
    siteId: string,
    weekStart: string,
    output: WeeklyReportOutput,
    model: string,
  ): Promise<string | null>;

  question(
    tenantId: string,
    id: string,
  ): Promise<{ id: string; deviceId: string; question: string; status: string } | null>;
  questionContext(
    tenantId: string,
    deviceId: string,
  ): Promise<{ site: SiteCtx; device: DeviceCtx } | null>;
  finishQuestion(
    tenantId: string,
    id: string,
    status: 'answered' | 'failed' | 'budget_exceeded',
    answer: QuestionOutput | null,
    failureReason: string | null,
    now: Date,
  ): Promise<void>;
}

/** After a weekly report is stored: the e-mails to the site's owners and admins. */
export interface WeeklyMailPlanner {
  plan(tenantId: string, siteId: string, reportId: string): Promise<number>;
}

export interface JobQueue {
  enqueueWeekly(job: WeeklySiteJob): Promise<void>;
}

/** Run a model call; a retryable failure on the last attempt becomes a stored failure instead. */
async function attempt<T>(
  run: () => Promise<RunOutcome<T>>,
  finalAttempt: boolean,
): Promise<RunOutcome<T>> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AiRetryableError) {
      if (finalAttempt) return { status: 'failed', reason: 'provider_unavailable' };
      throw error; // BullMQ retries with backoff
    }
    return {
      status: 'failed',
      reason: error instanceof AiFatalError ? fatalReason(error) : 'error',
    };
  }
}

/** The handlers of the `ai` queue. Pure over their ports, so the tests need no Redis or database. */
export class AiJobs {
  constructor(
    private readonly store: AiStore,
    private readonly runner: AiRunner,
    private readonly model: string,
    private readonly mail: WeeklyMailPlanner,
    private readonly queue: JobQueue,
  ) {}

  /** Diagnosis of one alarm. Returns what happened, for logs and tests. */
  async diagnose(job: DiagnoseJob, finalAttempt: boolean): Promise<string> {
    const ctx = await this.store.diagnosisContext(job.tenantId, job.alarmId);
    if (!ctx) return 'gone';
    if (!DIAGNOSED_CODES.includes(ctx.trigger.code)) return 'skipped';
    const outcome = await attempt(
      () =>
        this.runner.run(job.tenantId, 'diagnosis', (level) =>
          diagnosisRequest(ctx.site, ctx.device, ctx.trigger, level),
        ),
      finalAttempt,
    );
    const created = await this.store.saveDiagnosis(job.tenantId, job.alarmId, {
      status: outcome.status,
      failureReason: 'reason' in outcome ? outcome.reason : null,
      output: outcome.status === 'ok' ? outcome.output : null,
      model: outcome.status === 'ok' ? outcome.model : this.model,
    });
    return created ? outcome.status : 'exists';
  }

  /** Answers one question; the row says pending until this finishes. */
  async answer(job: QuestionJob, finalAttempt: boolean, now = new Date()): Promise<string> {
    const q = await this.store.question(job.tenantId, job.questionId);
    if (!q || q.status !== 'pending') return 'noop';
    const ctx = await this.store.questionContext(job.tenantId, q.deviceId);
    if (!ctx) {
      await this.store.finishQuestion(job.tenantId, q.id, 'failed', null, 'device_gone', now);
      return 'failed';
    }
    const outcome = await attempt(
      () =>
        this.runner.run(
          job.tenantId,
          'question',
          (level) => questionRequest(ctx.site, ctx.device, q.question, now, level),
          now,
        ),
      finalAttempt,
    );
    if (outcome.status === 'ok') {
      await this.store.finishQuestion(job.tenantId, q.id, 'answered', outcome.output, null, now);
    } else {
      const status = outcome.status === 'budget_exceeded' ? 'budget_exceeded' : 'failed';
      await this.store.finishQuestion(
        job.tenantId,
        q.id,
        status,
        null,
        'reason' in outcome ? outcome.reason : null,
        now,
      );
    }
    return outcome.status;
  }

  /** One site's report for the week; stored once (unique), then e-mailed. */
  async weeklySite(job: WeeklySiteJob, finalAttempt: boolean): Promise<string> {
    if (await this.store.weeklyReportExists(job.tenantId, job.siteId, job.weekStart)) {
      return 'exists';
    }
    const ctx = await this.store.weeklyContext(job.tenantId, job.siteId, job.weekStart);
    if (!ctx || ctx.devices.length === 0) return 'empty';
    const outcome = await attempt(
      () => this.runner.run(job.tenantId, 'weekly_report', (level) => weeklyRequest(ctx, level)),
      finalAttempt,
    );
    if (outcome.status !== 'ok') return outcome.status; // nothing to show; no row, next sweep may retry
    const id = await this.store.saveWeeklyReport(
      job.tenantId,
      job.siteId,
      job.weekStart,
      outcome.output,
      outcome.model,
    );
    if (!id) return 'exists';
    await this.mail.plan(job.tenantId, job.siteId, id);
    return 'ok';
  }

  /** Hourly: queue a report job for every site that is inside its Monday window and has none yet. */
  async weeklySweep(now: Date): Promise<number> {
    let queued = 0;
    for (const site of await this.store.allSites()) {
      const w = weekWindow(now, site.timezone);
      if (!w.eligible) continue;
      if (await this.store.weeklyReportExists(site.tenantId, site.id, w.weekStart)) continue;
      await this.queue.enqueueWeekly({
        tenantId: site.tenantId,
        siteId: site.id,
        weekStart: w.weekStart,
      });
      queued += 1;
    }
    return queued;
  }
}
