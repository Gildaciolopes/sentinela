import type { DiagnosisOutput, QuestionOutput, WeeklyReportOutput } from '@sentinela/schemas';
import {
  diagnosisRequest,
  helpRequest,
  questionRequest,
  type HelpCtx,
  weeklyRequest,
  type DeviceCtx,
  type DiagnosisTrigger,
  type SiteCtx,
  type WeeklyCtx,
} from './context.js';
import { AiFatalError, AiRetryableError, type AiTask } from './client.js';
import {
  DIAGNOSED_CODES,
  type DiagnoseJob,
  type HelpJob,
  type QuestionJob,
  type WeeklySiteJob,
} from './queue.js';
import { checkDiagnosis, checkHelp, checkQuestion, checkWeekly } from './fact-checks.js';
import { fatalReason, type AiRunner, type RunOutcome } from './runner.js';
import { weekWindow } from './week.js';
import type { WeeklyBatch } from './weekly-batch.js';

export type AiRowStatus = 'ok' | 'failed' | 'refused' | 'budget_exceeded';

export interface DiagnosisRecord {
  status: AiRowStatus;
  failureReason: string | null;
  output: DiagnosisOutput | null;
  /** The model that produced the final answer (the last one called when there is none). */
  model: string;
  /** True when that was the second, escalated call. */
  escalated: boolean;
}

export type WeeklyRecord =
  | {
      status: 'ok';
      output: WeeklyReportOutput;
      model: string;
      escalated: boolean;
      /** A fact check that failed on the final model: the answer was kept (stored as the reason). */
      factCheckWarning?: string;
    }
  | {
      status: Exclude<AiRowStatus, 'ok'>;
      failureReason: string | null;
      model: string;
      escalated: boolean;
    };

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
  /** The stored row of (site, week), whatever its status. */
  weeklyReportRef(
    tenantId: string,
    siteId: string,
    weekStart: string,
  ): Promise<{ id: string; status: AiRowStatus } | null>;
  weeklyContext(tenantId: string, siteId: string, weekStart: string): Promise<WeeklyCtx | null>;
  /**
   * Inserts the row unless (site, week) has one; returns its id when it was created. A failed,
   * refused or over-budget week is stored too (no output), so the dashboard can say so.
   */
  saveWeeklyReport(
    tenantId: string,
    siteId: string,
    weekStart: string,
    record: WeeklyRecord,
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

/** Checkout help questions (billing): the question row and the price list it is answered with. */
export interface HelpStore {
  helpRequest(
    tenantId: string,
    id: string,
  ): Promise<{ id: string; question: string; status: string; quote: HelpCtx['quote'] } | null>;
  helpPricing(): Promise<Pick<HelpCtx, 'tiers' | 'illustrative'>>;
  finishHelp(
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
  model: string,
): Promise<RunOutcome<T>> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AiRetryableError) {
      if (finalAttempt) {
        return { status: 'failed', reason: 'provider_unavailable', model, escalated: false };
      }
      throw error; // BullMQ retries with backoff
    }
    return {
      status: 'failed',
      reason: error instanceof AiFatalError ? fatalReason(error) : 'error',
      model,
      escalated: false,
    };
  }
}

export interface AiJobsOptions {
  /** Run the deterministic fact checks (fact-checks.ts) on parsed answers. Live mode only. */
  factChecks?: boolean;
  /** The batch flow: polled every 10 minutes, and used by the weekly sweep unless `batchSubmit` is false. */
  batch?: WeeklyBatch;
  /** `AI_WEEKLY_BATCH=off`: the sweep queues one normal job per site; in-flight batches are still polled. */
  batchSubmit?: boolean;
}

/** The handlers of the `ai` queue. Pure over their ports, so the tests need no Redis or database. */
export class AiJobs {
  constructor(
    private readonly store: AiStore & HelpStore,
    private readonly runner: AiRunner,
    /** The routed model of each task: stored on a row whose call never reached an answer. */
    private readonly models: Readonly<Record<AiTask, string>>,
    private readonly mail: WeeklyMailPlanner,
    private readonly queue: JobQueue,
    private readonly options: AiJobsOptions = {},
  ) {}

  /** Diagnosis of one alarm. Returns what happened, for logs and tests. */
  async diagnose(job: DiagnoseJob, finalAttempt: boolean, attemptsMade = 0): Promise<string> {
    const ctx = await this.store.diagnosisContext(job.tenantId, job.alarmId);
    if (!ctx) return 'gone';
    if (!DIAGNOSED_CODES.includes(ctx.trigger.code)) return 'skipped';
    const outcome = await attempt(
      () =>
        this.runner.run(
          job.tenantId,
          'diagnosis',
          (level) => diagnosisRequest(ctx.site, ctx.device, ctx.trigger, level),
          new Date(),
          `diagnose-${job.alarmId}`,
          this.options.factChecks ? (o) => checkDiagnosis(o, ctx.trigger, ctx.device) : undefined,
          { attempt: attemptsMade },
        ),
      finalAttempt,
      this.models.diagnosis,
    );
    const created = await this.store.saveDiagnosis(job.tenantId, job.alarmId, {
      status: outcome.status,
      failureReason:
        'reason' in outcome
          ? outcome.reason
          : outcome.status === 'ok'
            ? (outcome.factCheckWarning ?? null)
            : null,
      output: outcome.status === 'ok' ? outcome.output : null,
      model: 'model' in outcome ? outcome.model : this.models.diagnosis,
      escalated: 'escalated' in outcome ? outcome.escalated : false,
    });
    return created ? outcome.status : 'exists';
  }

  /** Answers one question; the row says pending until this finishes. */
  async answer(
    job: QuestionJob,
    finalAttempt: boolean,
    now = new Date(),
    attemptsMade = 0,
  ): Promise<string> {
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
          `question-${job.questionId}`,
          this.options.factChecks ? (o) => checkQuestion(o, ctx.site, ctx.device) : undefined,
          { attempt: attemptsMade },
        ),
      finalAttempt,
      this.models.question,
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

  /** Answers one checkout help question; the row says pending until this finishes. */
  async help(
    job: HelpJob,
    finalAttempt: boolean,
    now = new Date(),
    attemptsMade = 0,
  ): Promise<string> {
    const q = await this.store.helpRequest(job.tenantId, job.helpId);
    if (!q || q.status !== 'pending') return 'noop';
    const pricing = await this.store.helpPricing();
    const helpCtx: HelpCtx = { ...pricing, quote: q.quote };
    const outcome = await attempt(
      () =>
        this.runner.run(
          job.tenantId,
          'help',
          (level) => (level === 0 ? helpRequest(helpCtx, q.question) : null),
          now,
          `help-${job.helpId}`,
          this.options.factChecks ? (o) => checkHelp(o, helpCtx) : undefined,
          { attempt: attemptsMade },
        ),
      finalAttempt,
      this.models.help,
    );
    if (outcome.status === 'ok') {
      await this.store.finishHelp(job.tenantId, q.id, 'answered', outcome.output, null, now);
    } else {
      const status = outcome.status === 'budget_exceeded' ? 'budget_exceeded' : 'failed';
      await this.store.finishHelp(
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

  /**
   * One site's report for the week; stored once (unique), then e-mailed. A job that finds the report
   * already stored (a retry after the e-mail planning failed) plans the e-mails again: planning is
   * idempotent, so every recipient gets exactly one.
   */
  async weeklySite(job: WeeklySiteJob, finalAttempt: boolean, attemptsMade = 0): Promise<string> {
    const ref = await this.store.weeklyReportRef(job.tenantId, job.siteId, job.weekStart);
    if (ref) {
      if (ref.status === 'ok') await this.mail.plan(job.tenantId, job.siteId, ref.id);
      return 'exists';
    }
    const ctx = await this.store.weeklyContext(job.tenantId, job.siteId, job.weekStart);
    if (!ctx || ctx.devices.length === 0) return 'empty';
    const outcome = await attempt(
      () =>
        this.runner.run(
          job.tenantId,
          'weekly_report',
          (level) => weeklyRequest(ctx, level),
          new Date(),
          `weekly-${job.siteId}-${job.weekStart}`,
          this.options.factChecks ? (o) => checkWeekly(o, ctx) : undefined,
          { attempt: attemptsMade, startEscalated: job.escalate === true },
        ),
      finalAttempt,
      this.models.weekly_report,
    );
    if (outcome.status !== 'ok') {
      await this.store.saveWeeklyReport(job.tenantId, job.siteId, job.weekStart, {
        status: outcome.status,
        failureReason: 'reason' in outcome ? outcome.reason : outcome.status,
        model: 'model' in outcome ? outcome.model : this.models.weekly_report,
        escalated: 'escalated' in outcome ? outcome.escalated : false,
      });
      return outcome.status;
    }
    const id = await this.store.saveWeeklyReport(job.tenantId, job.siteId, job.weekStart, {
      status: 'ok',
      output: outcome.output,
      model: outcome.model,
      escalated: outcome.escalated,
      ...(outcome.factCheckWarning ? { factCheckWarning: outcome.factCheckWarning } : {}),
    });
    if (!id) return 'exists';
    await this.mail.plan(job.tenantId, job.siteId, id);
    return 'ok';
  }

  /**
   * Hourly: for every site that is inside its Monday window and has no report yet, queue a report
   * job, or (batch mode) submit them all as one Message Batch. Returns how many were handed on.
   */
  async weeklySweep(now: Date): Promise<number> {
    let queued = 0;
    const due: { site: SiteRef; weekStart: string }[] = [];
    for (const site of await this.store.allSites()) {
      const w = weekWindow(now, site.timezone);
      if (!w.eligible) continue;
      if (await this.store.weeklyReportExists(site.tenantId, site.id, w.weekStart)) continue;
      if (this.options.batch && this.options.batchSubmit !== false) {
        due.push({ site, weekStart: w.weekStart });
        continue;
      }
      await this.queue.enqueueWeekly({
        tenantId: site.tenantId,
        siteId: site.id,
        weekStart: w.weekStart,
      });
      queued += 1;
    }
    if (this.options.batch && this.options.batchSubmit !== false && due.length > 0) {
      queued = await this.options.batch.submit(due, now);
    }
    return queued;
  }

  /** Every 10 minutes: store the results of ended batches (and give up on stale ones). */
  async pollBatches(now: Date): Promise<number> {
    return this.options.batch ? this.options.batch.poll(now) : 0;
  }
}
