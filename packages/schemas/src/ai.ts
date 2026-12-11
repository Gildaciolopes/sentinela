import { z } from 'zod';

/** AI diagnosis, weekly reports and machine questions (Claude, in the worker). */

export const URGENCIES = ['low', 'medium', 'high', 'critical'] as const;
export const UrgencySchema = z.enum(URGENCIES);
export type Urgency = z.infer<typeof UrgencySchema>;

export const CAUSE_CATEGORIES = [
  'door_or_usage',
  'power_supply',
  'refrigerant_or_compressor',
  'condenser_or_airflow',
  'evaporator_or_defrost',
  'fan_or_bearing',
  'sensor_or_installation',
  'thermostat_or_settings',
  'unknown',
] as const;
export const CauseCategorySchema = z.enum(CAUSE_CATEGORIES);
export type CauseCategory = z.infer<typeof CauseCategorySchema>;

/** What Claude must return for one event (structured output schema). */
export const DiagnosisOutputSchema = z.object({
  causeCategory: CauseCategorySchema,
  likelyCause: z.string().min(1).max(600),
  urgency: UrgencySchema,
  recommendedAction: z.string().min(1).max(800),
  confidence: z.number().min(0).max(1),
  evidence: z.array(z.string().max(300)).max(6),
});
export type DiagnosisOutput = z.infer<typeof DiagnosisOutputSchema>;

export const DiagnosisSchema = DiagnosisOutputSchema.extend({
  id: z.string(),
  alarmId: z.string(),
  model: z.string(),
  createdAt: z.iso.datetime(),
});
export type Diagnosis = z.infer<typeof DiagnosisSchema>;

export const AI_STATUSES = ['ok', 'failed', 'refused', 'budget_exceeded'] as const;
export const AiStatusSchema = z.enum(AI_STATUSES);

/**
 * The diagnosis as the alarm detail returns it (null while none exists yet): the full output for
 * status ok, only the identity and the status otherwise.
 */
export const DiagnosisViewSchema = z.discriminatedUnion('status', [
  DiagnosisSchema.extend({ status: z.literal('ok') }),
  z.object({
    id: z.string(),
    alarmId: z.string(),
    status: z.enum(['failed', 'refused', 'budget_exceeded']),
    createdAt: z.iso.datetime(),
  }),
]);
export type DiagnosisView = z.infer<typeof DiagnosisViewSchema>;

export const WeeklyReportOutputSchema = z.object({
  summary: z.string().min(1).max(1200),
  highlights: z.array(z.string().max(300)).max(8),
  risks: z
    .array(
      z.object({
        equipment: z.string().max(120),
        risk: z.string().max(400),
        urgency: UrgencySchema,
      }),
    )
    .max(8),
  actions: z.array(z.string().max(400)).max(8),
  equipment: z.array(z.object({ name: z.string().max(120), line: z.string().max(300) })).max(30),
});
export type WeeklyReportOutput = z.infer<typeof WeeklyReportOutputSchema>;

/**
 * A weekly report as the API returns it. `status` is `ok` for a written report; a week whose
 * generation failed, was refused or ran over the budget has no content (empty summary and lists).
 */
export const WeeklyReportSchema = WeeklyReportOutputSchema.extend({
  summary: z.string().max(1200),
  status: AiStatusSchema.default('ok'),
  id: z.string(),
  siteId: z.string(),
  weekStart: z.iso.date(),
  model: z.string(),
  createdAt: z.iso.datetime(),
});
export type WeeklyReport = z.infer<typeof WeeklyReportSchema>;
export const WeeklyReportListSchema = z.object({
  reports: z.array(
    WeeklyReportSchema.pick({
      id: true,
      siteId: true,
      weekStart: true,
      summary: true,
      status: true,
      createdAt: true,
    }),
  ),
});

export const QuestionOutputSchema = z.object({
  answer: z.string().min(1).max(2000),
  confidence: z.number().min(0).max(1),
  usedData: z.array(z.string().max(200)).max(6),
});
export type QuestionOutput = z.infer<typeof QuestionOutputSchema>;

export const AskQuestionSchema = z.object({ question: z.string().trim().min(5).max(500) });
export type AskQuestion = z.infer<typeof AskQuestionSchema>;

export const QuestionStatusSchema = z.enum(['pending', 'answered', 'failed', 'budget_exceeded']);
export const QuestionSchema = z.object({
  id: z.string(),
  deviceId: z.string(),
  question: z.string(),
  status: QuestionStatusSchema,
  answer: QuestionOutputSchema.nullable(),
  createdAt: z.iso.datetime(),
  answeredAt: z.iso.datetime().nullable(),
});
export type Question = z.infer<typeof QuestionSchema>;

export const AI_TASKS = ['diagnosis', 'weekly_report', 'question', 'help'] as const;
export const AiTaskSchema = z.enum(AI_TASKS);
export const AiUsageRowSchema = z.object({
  tenantId: z.string(),
  tenantName: z.string(),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  task: AiTaskSchema,
  calls: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cacheReadTokens: z.number().int(),
  cacheWriteTokens: z.number().int(),
  estimatedCostUsd: z.number(),
  /** Calls that were the second, escalated call of a task (a bigger model after an unusable answer). */
  escalatedCalls: z.number().int().default(0),
  /** Calls made through the Message Batches API (billed at 50%; the cost above is discounted). */
  batchCalls: z.number().int().default(0),
});
/** Totals of one model over the month, across tenants. */
export const AiUsageModelSchema = z.object({
  model: z.string(),
  calls: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cacheReadTokens: z.number().int(),
  cacheWriteTokens: z.number().int(),
  estimatedCostUsd: z.number(),
  escalatedCalls: z.number().int(),
  batchCalls: z.number().int().default(0),
});
export const AiUsageReportSchema = z.object({
  rows: z.array(AiUsageRowSchema),
  /** Per-model totals of the month (all tenants). */
  byModel: z.array(AiUsageModelSchema).default([]),
  /** Escalated calls of the month (all tenants). */
  escalations: z.number().int().default(0),
  /** Batch calls of the month (all tenants). */
  batchCalls: z.number().int().default(0),
});
export type AiUsageReport = z.infer<typeof AiUsageReportSchema>;
