import {
  DiagnosisSchema,
  QuestionSchema,
  type Diagnosis,
  type Question,
  type Urgency,
} from '@sentinela/schemas';

/** Semantic token a urgency maps to: critical and high read as alarm, medium as warning. */
export type UrgencyToken = 'alarm' | 'warning' | 'muted';

export function urgencyToken(urgency: Urgency): UrgencyToken {
  if (urgency === 'critical' || urgency === 'high') return 'alarm';
  if (urgency === 'medium') return 'warning';
  return 'muted';
}

const CHIP_CLASS: Record<UrgencyToken, string> = {
  alarm: 'border-state-alarm bg-state-alarm-surface text-state-alarm',
  warning: 'border-state-warning bg-state-warning-surface text-state-warning',
  muted: 'border-border bg-muted text-muted-foreground',
};

export function urgencyChipClass(urgency: Urgency): string {
  return CHIP_CLASS[urgencyToken(urgency)];
}

/** What the panel shows for an alarm. */
export type DiagnosisView =
  { kind: 'ready'; diagnosis: Diagnosis } | { kind: 'pending' } | { kind: 'unavailable' };

const FAILED = new Set(['failed', 'refused', 'budget_exceeded', 'unavailable']);

/**
 * Reads the diagnosis out of an alarm detail body. An absent or null diagnosis means "not yet";
 * an object carrying a failed/refused/budget status (or one that does not parse) is unavailable.
 */
export function parseDiagnosisView(body: unknown): DiagnosisView {
  const raw = (body as { diagnosis?: unknown } | null)?.diagnosis;
  if (raw === undefined || raw === null) return { kind: 'pending' };
  const status = (raw as { status?: unknown }).status;
  if (typeof status === 'string' && FAILED.has(status)) return { kind: 'unavailable' };
  const parsed = DiagnosisSchema.safeParse(raw);
  if (parsed.success) return { kind: 'ready', diagnosis: parsed.data };
  return { kind: 'unavailable' };
}

/** The "generating..." hint is only honest for a fresh alarm. */
export const GENERATING_WINDOW_MS = 5 * 60_000;

export function isGenerating(openedAt: string, now: number): boolean {
  const opened = Date.parse(openedAt);
  return Number.isFinite(opened) && now - opened < GENERATING_WINDOW_MS;
}

export function confidencePercent(confidence: number): number {
  return Math.round(Math.min(1, Math.max(0, confidence)) * 100);
}

export const POLL_INTERVAL_MS = 2000;
export const POLL_TIMEOUT_MS = 60_000;

export type PollDecision = 'continue' | 'done' | 'timeout';

/** Keep polling a question every 2 s while pending; stop when answered or after 60 s. */
export function pollDecision(question: Question | null, elapsedMs: number): PollDecision {
  if (question && question.status !== 'pending') return 'done';
  return elapsedMs >= POLL_TIMEOUT_MS ? 'timeout' : 'continue';
}

export function parseQuestion(body: unknown): Question | null {
  const parsed = QuestionSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/** Key under `Ai.ask.error` for a failed submit. */
export function askErrorKey(status: number, code: string): 'rateLimit' | 'budget' | 'generic' {
  if (/budget/i.test(code)) return 'budget';
  if (status === 429) return 'rateLimit';
  return 'generic';
}

/** `2026-12-07` (a Monday, no time zone) as a readable date. */
export function formatWeek(isoDate: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(
      new Date(`${isoDate}T00:00:00Z`),
    );
  } catch {
    return isoDate;
  }
}
