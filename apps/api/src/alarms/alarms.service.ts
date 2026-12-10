import { Inject, Injectable } from '@nestjs/common';
import type {
  AckAlarm,
  AlarmAck,
  AlarmDetail,
  AlarmQuery,
  AlarmWithAck,
  DiagnosisView,
} from '@sentinela/schemas';
import { toDiagnosisView } from '../ai/diagnosis-view.js';
import type { Actor } from '../auth/actor.js';
import { forbidden, notFound } from '../common/api-error.js';
import { AlarmBus } from '../alerts/alarm-bus.js';
import { auditAs, writeAudit } from '../audit/audit.js';
import { PrismaService } from '../db/prisma.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { toAlarm, WITH_DEVICE } from './alarm-mapping.js';

/** The alarm detail with its acknowledgement (a superset of the F3b response). */
export type AlarmDetailWithAck = AlarmDetail & {
  ack: AlarmAck | null;
  /** null while the AI has not answered (or is off). */
  diagnosis: DiagnosisView | null;
};

@Injectable()
export class AlarmsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PolicyService) private readonly policy: PolicyService,
    @Inject(AlarmBus) private readonly bus: AlarmBus,
  ) {}

  /**
   * Newest first, within the actor's scope; `siteId` narrows it and is checked like any site;
   * `deviceId` narrows it to one device checked like any device (404 other tenant, 403 outside an
   * ADMIN's sites); `code` filters by alarm code.
   */
  async list(actor: Actor, query: AlarmQuery): Promise<AlarmWithAck[]> {
    const scope = query.siteId
      ? {
          tenantId: (await this.policy.assertSiteAccess(actor, query.siteId)).tenantId,
          siteId: query.siteId,
        }
      : this.policy.scopeSiteData(actor);
    if (query.deviceId) await this.policy.assertDeviceAccess(actor, query.deviceId);
    const rows = await this.prisma.client.alarm.findMany({
      where: {
        ...scope,
        ...(query.deviceId ? { deviceId: query.deviceId } : {}),
        ...(query.code ? { code: query.code } : {}),
        ...(query.state ? { state: query.state } : {}),
      },
      orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
      take: query.limit,
      include: WITH_DEVICE,
    });
    return rows.map(toAlarm);
  }

  /** Open alarms within the actor's scope (the nav badge: no rows are loaded). */
  async countOpen(actor: Actor): Promise<number> {
    return this.prisma.client.alarm.count({
      where: { ...this.policy.scopeSiteData(actor), state: 'OPEN' },
    });
  }

  async get(actor: Actor, id: string): Promise<AlarmDetailWithAck> {
    if (!actor.tenantId || actor.role === 'PLATFORM') throw notFound();
    const alarm = await this.prisma.client.alarm.findFirst({
      where: { id, tenantId: actor.tenantId },
      include: WITH_DEVICE,
    });
    if (!alarm) throw notFound();
    if (!this.policy.canReachSite(actor, alarm.siteId)) {
      throw forbidden('This alarm is outside your scope');
    }
    // The raw events of this episode: same device, code and channel, from the raise to the clear.
    const events = await this.prisma.client.alarmEvent.findMany({
      where: {
        tenantId: alarm.tenantId,
        deviceId: alarm.deviceId,
        code: alarm.code,
        channel: alarm.channel,
        receivedAt: { gte: alarm.openedAt, ...(alarm.closedAt ? { lte: alarm.closedAt } : {}) },
      },
      orderBy: [{ receivedAt: 'asc' }, { eventId: 'asc' }],
      take: 200,
    });
    const diagnosis = await this.prisma.client.aiDiagnosis.findFirst({
      where: { tenantId: alarm.tenantId, alarmId: alarm.id },
    });
    return {
      ...toAlarm(alarm),
      diagnosis: diagnosis ? toDiagnosisView(diagnosis) : null,
      events: events
        .filter((e) => e.kind !== 'UNKNOWN')
        .map((e) => ({
          kind: e.kind as 'RAISE' | 'CLEAR',
          value: e.value,
          deviceTime: e.deviceTime?.toISOString() ?? null,
          receivedAt: e.receivedAt.toISOString(),
        })),
    };
  }

  /**
   * Acknowledges from the dashboard. 404 for another tenant's alarm, 403 for an ADMIN whose
   * assignments do not include its site. Idempotent: a second acknowledgement changes nothing and
   * returns the first one. Closed alarms may be acknowledged late.
   */
  async acknowledge(actor: Actor, id: string, input: AckAlarm): Promise<AlarmWithAck> {
    if (!actor.tenantId || actor.role === 'PLATFORM') throw notFound();
    const tenantId = actor.tenantId;
    const found = await this.prisma.client.alarm.findFirst({
      where: { id, tenantId },
      select: { deviceId: true },
    });
    if (!found) throw notFound();
    await this.policy.assertDeviceAccess(actor, found.deviceId);

    const now = new Date();
    const changed = await this.prisma.client.$transaction(async (tx) => {
      const { count } = await tx.alarm.updateMany({
        where: { id, tenantId, ackedAt: null },
        data: {
          ackedAt: now,
          ackedByUserId: actor.userId,
          ackedByEmployeeId: null,
          ackedByName: actor.name,
          ackChannel: 'DASHBOARD',
          ackNote: input.note ?? null,
        },
      });
      if (count === 1) {
        await writeAudit(
          tx,
          auditAs(actor, {
            action: 'alarm.ack',
            entityType: 'Alarm',
            entityId: id,
            data: { channel: 'DASHBOARD' },
          }),
        );
      }
      return count === 1;
    });
    const alarm = await this.prisma.client.alarm.findFirst({
      where: { id, tenantId },
      include: WITH_DEVICE,
    });
    if (!alarm) throw notFound();
    if (changed) await this.bus.publish(tenantId, { type: 'acknowledged', alarmId: id });
    return toAlarm(alarm);
  }

  /**
   * One alarm for the live stream, or null when it is not the actor's to see: other tenant or,
   * for an ADMIN, a site outside the assignments. The signal on Redis carries only an id, so this
   * scoped read is what decides who receives what.
   */
  async forStream(actor: Actor, alarmId: string): Promise<AlarmWithAck | null> {
    if (!actor.tenantId || actor.role === 'PLATFORM') return null;
    const alarm = await this.prisma.client.alarm.findFirst({
      where: { id: alarmId, tenantId: actor.tenantId },
      include: WITH_DEVICE,
    });
    if (!alarm || !this.policy.canReachSite(actor, alarm.siteId)) return null;
    return toAlarm(alarm);
  }
}
