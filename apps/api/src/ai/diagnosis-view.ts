import { CauseCategorySchema, UrgencySchema, type DiagnosisView } from '@sentinela/schemas';

export interface DiagnosisRow {
  id: string;
  alarmId: string;
  status: 'ok' | 'failed' | 'refused' | 'budget_exceeded';
  causeCategory: string | null;
  likelyCause: string | null;
  urgency: string | null;
  recommendedAction: string | null;
  confidence: number | null;
  evidence: string[];
  model: string;
  createdAt: Date;
}

/**
 * What the API shows of a stored diagnosis: the full output for status ok, only identity and
 * status otherwise. A row marked ok whose columns do not parse is shown as failed.
 */
export function toDiagnosisView(r: DiagnosisRow): DiagnosisView {
  const createdAt = r.createdAt.toISOString();
  const cause = CauseCategorySchema.safeParse(r.causeCategory);
  const urgency = UrgencySchema.safeParse(r.urgency);
  if (
    r.status === 'ok' &&
    cause.success &&
    urgency.success &&
    r.likelyCause !== null &&
    r.recommendedAction !== null &&
    r.confidence !== null
  ) {
    return {
      id: r.id,
      alarmId: r.alarmId,
      status: 'ok',
      causeCategory: cause.data,
      likelyCause: r.likelyCause,
      urgency: urgency.data,
      recommendedAction: r.recommendedAction,
      confidence: r.confidence,
      evidence: r.evidence,
      model: r.model,
      createdAt,
    };
  }
  return {
    id: r.id,
    alarmId: r.alarmId,
    status: r.status === 'ok' ? 'failed' : r.status,
    createdAt,
  };
}
