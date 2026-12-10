import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  QuestionOutputSchema,
  WeeklyReportOutputSchema,
  type AskQuestion,
  type Question,
  type WeeklyReport,
} from '@sentinela/schemas';
import type { Actor } from '../auth/actor.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { notFound } from '../common/api-error.js';
import { Throttle } from '../common/throttle.js';
import { PrismaService } from '../db/prisma.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { AiQueueProducer } from './queue.js';

/** Questions one user may ask per hour, and all users of one tenant together. */
export const QUESTIONS_PER_USER_HOUR = 10;
export const QUESTIONS_PER_TENANT_HOUR = 60;
const HOUR_MS = 3_600_000;

const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

@Injectable()
export class AiService {
  private readonly logger = new Logger('AiService');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
    @Inject(Throttle) private readonly throttle: Throttle,
    @Inject(AiQueueProducer) private readonly queue: AiQueueProducer,
  ) {}

  /** Newest week first. 404 other tenant, 403 outside an ADMIN's sites (policy service). */
  async listReports(actor: Actor, siteId: string): Promise<{ reports: WeeklyReport[] }> {
    const site = await this.policy.assertSiteAccess(actor, siteId);
    const rows = await this.prisma.client.weeklyReport.findMany({
      where: { tenantId: site.tenantId, siteId: site.id },
      orderBy: [{ weekStart: 'desc' }, { id: 'desc' }],
      take: 52,
    });
    return { reports: rows.map(toReport) };
  }

  async getReport(actor: Actor, id: string): Promise<WeeklyReport> {
    if (!actor.tenantId || actor.role === 'PLATFORM') throw notFound();
    const row = await this.prisma.client.weeklyReport.findFirst({
      where: { id, tenantId: actor.tenantId },
    });
    if (!row) throw notFound();
    await this.policy.assertSiteAccess(actor, row.siteId); // 403 outside an ADMIN's sites
    return toReport(row);
  }

  /** Stores the question as pending and queues the job; the answer is read by polling. */
  async ask(actor: Actor, deviceId: string, input: AskQuestion): Promise<{ id: string }> {
    const device = await this.policy.assertDeviceAccess(actor, deviceId);
    const tenantId = device.tenantId;
    this.throttle.hit(`ai-question:${actor.userId}`, QUESTIONS_PER_USER_HOUR, HOUR_MS);
    this.throttle.hit(`ai-question-tenant:${tenantId}`, QUESTIONS_PER_TENANT_HOUR, HOUR_MS);

    const row = await this.prisma.client.$transaction(async (tx) => {
      const created = await tx.aiQuestion.create({
        data: { tenantId, deviceId: device.id, userId: actor.userId, question: input.question },
      });
      await writeAudit(
        tx,
        auditAs(actor, {
          action: 'ai.question',
          entityType: 'Device',
          entityId: device.id,
          data: { questionId: created.id },
        }),
      );
      return created;
    });
    try {
      await this.queue.enqueueQuestion({ tenantId, questionId: row.id });
    } catch (error) {
      // Nobody would ever answer it: say so instead of leaving it pending.
      this.logger.warn(
        `could not queue question ${row.id}: ${error instanceof Error ? error.message : 'error'}`,
      );
      await this.prisma.client.aiQuestion.updateMany({
        where: { id: row.id, tenantId },
        data: { status: 'failed', failureReason: 'queue_unavailable', answeredAt: new Date() },
      });
    }
    return { id: row.id };
  }

  /** The asker, or the tenant's OWNER; other tenant is 404, a device outside an ADMIN's sites 403. */
  async getQuestion(actor: Actor, id: string): Promise<Question> {
    if (!actor.tenantId || actor.role === 'PLATFORM') throw notFound();
    const row = await this.prisma.client.aiQuestion.findFirst({
      where: { id, tenantId: actor.tenantId },
    });
    if (!row) throw notFound();
    if (row.userId !== actor.userId && actor.role !== 'OWNER') throw notFound();
    await this.policy.assertDeviceAccess(actor, row.deviceId);
    const answer = QuestionOutputSchema.safeParse(row.answer);
    return {
      id: row.id,
      deviceId: row.deviceId,
      question: row.question,
      status: row.status,
      answer: row.status === 'answered' && answer.success ? answer.data : null,
      createdAt: row.createdAt.toISOString(),
      answeredAt: row.answeredAt?.toISOString() ?? null,
    };
  }
}

interface ReportRow {
  id: string;
  siteId: string;
  weekStart: Date;
  status: 'ok' | 'failed' | 'refused' | 'budget_exceeded';
  summary: string;
  highlights: unknown;
  risks: unknown;
  actions: unknown;
  equipment: unknown;
  model: string;
  createdAt: Date;
}

function toReport(r: ReportRow): WeeklyReport {
  if (r.status !== 'ok') {
    // No output was ever stored: only the identity and the status leave the API.
    return {
      id: r.id,
      siteId: r.siteId,
      weekStart: isoDate(r.weekStart),
      status: r.status,
      model: r.model,
      createdAt: r.createdAt.toISOString(),
      summary: '',
      highlights: [],
      risks: [],
      actions: [],
      equipment: [],
    };
  }
  const out = WeeklyReportOutputSchema.safeParse({
    summary: r.summary,
    highlights: r.highlights,
    risks: r.risks,
    actions: r.actions,
    equipment: r.equipment,
  });
  return {
    id: r.id,
    siteId: r.siteId,
    weekStart: isoDate(r.weekStart),
    status: r.status,
    model: r.model,
    createdAt: r.createdAt.toISOString(),
    ...(out.success
      ? out.data
      : { summary: r.summary, highlights: [], risks: [], actions: [], equipment: [] }),
  };
}
