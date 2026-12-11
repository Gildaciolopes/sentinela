import { Inject, Injectable } from '@nestjs/common';
import { SystemPrismaService } from '../db/system-prisma.service.js';
import type { BatchDirectory, BatchItemRef, BatchRecord, BatchStatus } from './weekly-batch.js';

/**
 * SYSTEM CLIENT: `AiBatch` is platform-level (one batch holds requests of several tenants, so it
 * belongs to none), and the poll looks across tenants for the items of a batch. Rows hold ids,
 * statuses and counts only: no name, prompt or answer. Everything tenant-specific that follows
 * (the report, the usage row, the e-mails) goes through the tenant-scoped client.
 */
@Injectable()
export class AiBatchDirectory implements BatchDirectory {
  constructor(@Inject(SystemPrismaService) private readonly system: SystemPrismaService) {}

  async create(task: string, week: string, requestCount: number, now: Date): Promise<string> {
    const row = await this.system.client.aiBatch.create({
      data: { task, week, status: 'submitting', requestCount, submittedAt: now },
      select: { id: true },
    });
    return row.id;
  }

  async attach(id: string, providerBatchId: string): Promise<void> {
    await this.system.client.aiBatch.update({
      where: { id },
      data: { providerBatchId, status: 'in_progress' },
    });
  }

  async setStatus(
    id: string,
    status: BatchStatus,
    endedAt: Date | null = null,
    error: string | null = null,
  ): Promise<void> {
    await this.system.client.aiBatch.update({
      where: { id },
      data: { status, ...(endedAt ? { endedAt } : {}), ...(error ? { error } : {}) },
    });
  }

  async markCanceling(id: string, at: Date): Promise<void> {
    await this.system.client.aiBatch.update({
      where: { id },
      data: { status: 'canceling', canceledAt: at },
    });
  }

  async open(): Promise<BatchRecord[]> {
    const rows = await this.system.client.aiBatch.findMany({
      where: { status: { in: ['submitting', 'in_progress', 'canceling', 'ended'] } },
      orderBy: { submittedAt: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id,
      providerBatchId: r.providerBatchId,
      task: r.task,
      week: r.week,
      status: r.status as BatchStatus,
      submittedAt: r.submittedAt,
      endedAt: r.endedAt,
      canceledAt: r.canceledAt,
      requestCount: r.requestCount,
      error: r.error,
    }));
  }

  async items(batchId: string): Promise<BatchItemRef[]> {
    const rows = await this.system.client.aiBatchItem.findMany({
      where: { batchId },
      select: {
        id: true,
        tenantId: true,
        siteId: true,
        weekStart: true,
        state: true,
        failures: true,
      },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenantId,
      siteId: r.siteId,
      weekStart: r.weekStart.toISOString().slice(0, 10),
      state: r.state as BatchItemRef['state'],
      failures: r.failures,
    }));
  }
}
