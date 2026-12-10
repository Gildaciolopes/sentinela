import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import type { Actor } from '../src/auth/actor.js';
import { ApiError } from '../src/common/api-error.js';
import { Throttle } from '../src/common/throttle.js';
import { toDiagnosisView } from '../src/ai/diagnosis-view.js';
import { AiService, QUESTIONS_PER_USER_HOUR } from '../src/ai/ai.service.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { PolicyService } from '../src/policy/policy.service.js';
import { buildAlarmMail, type AlarmMailInput } from '../src/alerts/templates.js';
import { buildWeeklyMail } from '../src/ai/weekly-template.js';
import {
  DiagnosisViewSchema,
  WeeklyReportListSchema,
  WeeklyReportSchema,
} from '@sentinela/schemas';
import type { AiQueueProducer } from '../src/ai/queue.js';

const DEVICES = [
  { id: 'd-centro', tenantId: 'fresh', siteId: 'centro' },
  { id: 'd-fabrica', tenantId: 'fresh', siteId: 'fabrica' },
  { id: 'd-praia', tenantId: 'polar', siteId: 'praia' },
];
const SITES = [
  { id: 'centro', tenantId: 'fresh', timezone: 'UTC', name: 'Centro' },
  { id: 'fabrica', tenantId: 'fresh', timezone: 'UTC', name: 'Fábrica' },
  { id: 'praia', tenantId: 'polar', timezone: 'UTC', name: 'Praia' },
];

interface QRow {
  id: string;
  tenantId: string;
  deviceId: string;
  userId: string;
  question: string;
  status: 'pending' | 'answered' | 'failed' | 'budget_exceeded';
  answer: unknown;
  createdAt: Date;
  answeredAt: Date | null;
}
interface RRow {
  id: string;
  tenantId: string;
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

function fixture() {
  const questions: QRow[] = [];
  const reports: RRow[] = [
    {
      id: 'r1',
      tenantId: 'fresh',
      siteId: 'centro',
      weekStart: new Date('2026-12-07T00:00:00Z'),
      status: 'ok',
      summary: 'Semana boa.',
      highlights: [],
      risks: [],
      actions: [],
      equipment: [],
      model: 'm',
      createdAt: new Date('2026-12-14T11:00:00Z'),
    },
    {
      id: 'r-failed',
      tenantId: 'fresh',
      siteId: 'centro',
      weekStart: new Date('2026-11-30T00:00:00Z'),
      status: 'budget_exceeded',
      summary: '',
      highlights: [],
      risks: [],
      actions: [],
      equipment: [],
      model: 'm',
      createdAt: new Date('2026-12-07T11:00:00Z'),
    },
    {
      ...({} as RRow),
      id: 'r2',
      tenantId: 'fresh',
      siteId: 'fabrica',
      weekStart: new Date('2026-12-07T00:00:00Z'),
      status: 'ok',
      summary: 'x',
      highlights: [],
      risks: [],
      actions: [],
      equipment: [],
      model: 'm',
      createdAt: new Date(),
    },
    {
      ...({} as RRow),
      id: 'r3',
      tenantId: 'polar',
      siteId: 'praia',
      weekStart: new Date('2026-12-07T00:00:00Z'),
      status: 'ok',
      summary: 'x',
      highlights: [],
      risks: [],
      actions: [],
      equipment: [],
      model: 'm',
      createdAt: new Date(),
    },
  ];
  const queued: unknown[] = [];
  let queueFails = false;
  const audits: unknown[] = [];
  const client = {
    site: {
      findFirst: (args: { where: { id: string; tenantId: string } }) => {
        checkTenantScope('Site', 'findFirst', args);
        return Promise.resolve(
          SITES.find((s) => s.id === args.where.id && s.tenantId === args.where.tenantId) ?? null,
        );
      },
    },
    device: {
      findFirst: (args: { where: { id: string; tenantId: string } }) => {
        checkTenantScope('Device', 'findFirst', args);
        return Promise.resolve(
          DEVICES.find((d) => d.id === args.where.id && d.tenantId === args.where.tenantId) ?? null,
        );
      },
    },
    weeklyReport: {
      findMany: (args: { where: { tenantId: string; siteId: string } }) => {
        checkTenantScope('WeeklyReport', 'findMany', args);
        return Promise.resolve(
          reports.filter(
            (r) => r.tenantId === args.where.tenantId && r.siteId === args.where.siteId,
          ),
        );
      },
      findFirst: (args: { where: { id: string; tenantId: string } }) => {
        checkTenantScope('WeeklyReport', 'findFirst', args);
        return Promise.resolve(
          reports.find((r) => r.id === args.where.id && r.tenantId === args.where.tenantId) ?? null,
        );
      },
    },
    aiQuestion: {
      create: (args: {
        data: Omit<QRow, 'id' | 'status' | 'answer' | 'createdAt' | 'answeredAt'>;
      }) => {
        checkTenantScope('AiQuestion', 'create', args);
        const row: QRow = {
          ...args.data,
          id: `q${questions.length + 1}`,
          status: 'pending',
          answer: null,
          createdAt: new Date(),
          answeredAt: null,
        };
        questions.push(row);
        return Promise.resolve(row);
      },
      findFirst: (args: { where: { id: string; tenantId: string } }) => {
        checkTenantScope('AiQuestion', 'findFirst', args);
        return Promise.resolve(
          questions.find((q) => q.id === args.where.id && q.tenantId === args.where.tenantId) ??
            null,
        );
      },
      updateMany: (args: { where: { id: string; tenantId: string }; data: Partial<QRow> }) => {
        checkTenantScope('AiQuestion', 'updateMany', args);
        const q = questions.find((x) => x.id === args.where.id);
        if (q) Object.assign(q, args.data);
        return Promise.resolve({ count: q ? 1 : 0 });
      },
    },
    auditLog: { create: (a: unknown) => (audits.push(a), Promise.resolve({})) },
    $transaction: <T>(fn: (tx: unknown) => Promise<T>) => fn(client),
  };
  const prisma = { client } as unknown as PrismaService;
  const producer = {
    enqueueQuestion: (j: unknown) =>
      queueFails ? Promise.reject(new Error('redis down')) : (queued.push(j), Promise.resolve()),
  } as unknown as AiQueueProducer;
  const throttle = new Throttle();
  const service = new AiService(prisma, new PolicyService(prisma), throttle, producer);
  return { service, questions, queued, audits, failQueue: () => (queueFails = true) };
}

const actor = (over: Partial<Actor>): Actor => ({
  userId: 'u-owner',
  role: 'OWNER',
  tenantId: 'fresh',
  siteIds: [],
  name: 'Owner',
  email: 'o@x',
  tenant: { id: 'fresh', name: 'Fresh', slug: 'fresh', status: 'ACTIVE' },
  ...over,
});
const owner = actor({});
const admin = actor({ userId: 'u-admin', role: 'ADMIN', siteIds: ['centro'] });
const polarOwner = actor({
  userId: 'u-polar',
  tenantId: 'polar',
  tenant: { id: 'polar', name: 'Polar', slug: 'polar', status: 'ACTIVE' },
});
const platform = actor({ userId: 'u-plat', role: 'PLATFORM', tenantId: null, tenant: null });

const code = async (p: Promise<unknown>): Promise<number | string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof ApiError ? e.getStatus() : 'other';
  }
};

describe('weekly reports are scoped like their site', () => {
  it('lists and reads within scope', async () => {
    const { service } = fixture();
    expect((await service.listReports(owner, 'centro')).reports.map((r) => r.id)).toEqual([
      'r1',
      'r-failed',
    ]);
    expect((await service.getReport(admin, 'r1')).weekStart).toBe('2026-12-07');
  });

  it('a week without a report is listed and read with its status and no content', async () => {
    const { service } = fixture();
    const list = (await service.listReports(owner, 'centro')).reports;
    expect(list.find((r) => r.id === 'r1')!.status).toBe('ok');
    expect(list.find((r) => r.id === 'r-failed')).toMatchObject({
      status: 'budget_exceeded',
      summary: '',
    });
    const one = WeeklyReportSchema.parse(await service.getReport(owner, 'r-failed'));
    expect(one).toMatchObject({ status: 'budget_exceeded', highlights: [], equipment: [] });
    expect(WeeklyReportListSchema.parse({ reports: list }).reports).toHaveLength(2);
  });

  it('other tenant is 404 and an unassigned site is 403', async () => {
    const { service } = fixture();
    expect(await code(service.listReports(polarOwner, 'centro'))).toBe(404);
    expect(await code(service.getReport(polarOwner, 'r1'))).toBe(404);
    expect(await code(service.listReports(admin, 'fabrica'))).toBe(403);
    expect(await code(service.getReport(admin, 'r2'))).toBe(403);
    expect(await code(service.getReport(platform, 'r1'))).toBe(404);
    expect(await code(service.getReport(owner, 'nope'))).toBe(404);
  });
});

describe('questions', () => {
  it('stores it pending, queues the job and audits it', async () => {
    const { service, questions, queued, audits } = fixture();
    const { id } = await service.ask(admin, 'd-centro', { question: 'Por que alarmou ontem?' });
    expect(questions[0]).toMatchObject({
      id,
      tenantId: 'fresh',
      deviceId: 'd-centro',
      userId: 'u-admin',
      status: 'pending',
    });
    expect(queued).toEqual([{ tenantId: 'fresh', questionId: id }]);
    expect(audits).toHaveLength(1);
  });

  it('scope: other tenant 404, device outside the admin sites 403, platform 404', async () => {
    const { service, queued } = fixture();
    const q = { question: 'Tudo bem com ele?' };
    expect(await code(service.ask(polarOwner, 'd-centro', q))).toBe(404);
    expect(await code(service.ask(admin, 'd-fabrica', q))).toBe(403);
    expect(await code(service.ask(platform, 'd-centro', q))).toBe(404);
    expect(queued).toHaveLength(0);
  });

  it('throttles to 10 per hour per user (429), other users unaffected', async () => {
    const { service } = fixture();
    for (let i = 0; i < QUESTIONS_PER_USER_HOUR; i += 1) {
      await service.ask(owner, 'd-centro', { question: `Pergunta número ${i}?` });
    }
    expect(await code(service.ask(owner, 'd-centro', { question: 'Mais uma pergunta?' }))).toBe(
      429,
    );
    expect(await code(service.ask(admin, 'd-centro', { question: 'Mais uma pergunta?' }))).toBe(
      'ok',
    );
  });

  it('only the asker or the tenant OWNER reads it; other tenant is 404', async () => {
    const { service } = fixture();
    const { id } = await service.ask(admin, 'd-centro', { question: 'Por que alarmou ontem?' });
    expect((await service.getQuestion(admin, id)).status).toBe('pending');
    expect((await service.getQuestion(owner, id)).answer).toBeNull();
    const otherAdmin = actor({ userId: 'u-admin2', role: 'ADMIN', siteIds: ['centro'] });
    expect(await code(service.getQuestion(otherAdmin, id))).toBe(404);
    expect(await code(service.getQuestion(polarOwner, id))).toBe(404);
    expect(await code(service.getQuestion(platform, id))).toBe(404);
  });

  it('shows the answer once answered, and fails visibly when the queue is down', async () => {
    const f = fixture();
    const { id } = await f.service.ask(owner, 'd-centro', {
      question: 'A temperatura está normal?',
    });
    Object.assign(f.questions[0]!, {
      status: 'answered',
      answer: { answer: 'Sim.', confidence: 0.8, usedData: ['7 dias'] },
      answeredAt: new Date(),
    });
    expect((await f.service.getQuestion(owner, id)).answer).toMatchObject({ answer: 'Sim.' });

    const g = fixture();
    g.failQueue();
    const { id: id2 } = await g.service.ask(owner, 'd-centro', {
      question: 'A temperatura está normal?',
    });
    expect((await g.service.getQuestion(owner, id2)).status).toBe('failed');
  });
});

describe('diagnosis view', () => {
  const base = {
    id: 'x1',
    alarmId: 'a1',
    model: 'claude-opus-5-5',
    createdAt: new Date('2026-12-10T14:00:00Z'),
    evidence: ['a'],
  };

  it('ok carries the whole output; the others only identity and status', () => {
    const ok = toDiagnosisView({
      ...base,
      status: 'ok',
      causeCategory: 'power_supply',
      likelyCause: 'Falta de energia.',
      urgency: 'high',
      recommendedAction: 'Ver o disjuntor.',
      confidence: 0.7,
    });
    expect(DiagnosisViewSchema.parse(ok)).toMatchObject({ status: 'ok', urgency: 'high' });
    for (const status of ['failed', 'refused', 'budget_exceeded'] as const) {
      const v = toDiagnosisView({
        ...base,
        status,
        causeCategory: null,
        likelyCause: null,
        urgency: null,
        recommendedAction: null,
        confidence: null,
      });
      expect(v).toEqual({ id: 'x1', alarmId: 'a1', status, createdAt: '2026-12-10T14:00:00.000Z' });
      expect(DiagnosisViewSchema.safeParse(v).success).toBe(true);
    }
  });

  it('an ok row with broken columns is shown as failed, not as a bad ok', () => {
    const v = toDiagnosisView({
      ...base,
      status: 'ok',
      causeCategory: 'weird',
      likelyCause: 'x',
      urgency: 'high',
      recommendedAction: 'y',
      confidence: 0.5,
    });
    expect(v.status).toBe('failed');
  });
});

describe('e-mails', () => {
  const closing: AlarmMailInput = {
    kind: 'CLOSE',
    sequence: 0,
    reminderMax: 3,
    recipientName: 'Ana',
    siteId: 's1',
    siteName: 'Padaria Centro',
    timezone: 'America/Sao_Paulo',
    deviceName: 'Freezer 2',
    code: 'ANOMALY',
    channel: 1,
    peakValue: 7.4,
    threshold: 4,
    openedAt: new Date('2026-12-10T14:00:00Z'),
    closedAt: new Date('2026-12-10T15:00:00Z'),
    webUrl: 'https://app.example',
    ackUrl: null,
    ack: null,
  };
  const diagnosis = {
    causeCategory: 'fan_or_bearing' as const,
    likelyCause: 'Rolamento do compressor com desgaste.',
    urgency: 'high' as const,
    recommendedAction: 'Chamar um técnico para o Freezer 2.',
    confidence: 0.62,
    evidence: [],
  };

  it('the closing e-mail includes cause, urgency, action, confidence and the disclaimer', () => {
    const m = buildAlarmMail({ ...closing, diagnosis });
    for (const part of [
      'Diagnóstico automático (IA)',
      'Rolamento do compressor',
      'Urgência: alta',
      'Chamar um técnico',
      'Confiança: 62%',
      'não substitui',
    ]) {
      expect(m.text).toContain(part);
    }
    expect(m.html).toContain('Rolamento do compressor');
    expect(m.html).toContain('não substitui');
  });

  it('without a diagnosis (or on other kinds) the e-mail is unchanged', () => {
    expect(buildAlarmMail({ ...closing, diagnosis: null }).text).not.toContain('Diagnóstico');
    expect(buildAlarmMail(closing).text).not.toContain('Diagnóstico');
    const open = buildAlarmMail({
      ...closing,
      kind: 'OPEN',
      closedAt: null,
      ackUrl: 'https://x/ack?token=t',
      diagnosis,
    });
    expect(open.text).not.toContain('Diagnóstico');
  });

  it('escapes the model text in the HTML part', () => {
    const m = buildAlarmMail({
      ...closing,
      diagnosis: { ...diagnosis, likelyCause: '<script>x</script>' },
    });
    expect(m.html).not.toContain('<script>');
  });

  it('the weekly e-mail has summary, risks, actions and a line per equipment', () => {
    const m = buildWeeklyMail({
      recipientName: 'Ana',
      siteId: 's1',
      siteName: 'Padaria Centro',
      weekStart: '2026-12-07',
      webUrl: 'https://app.example',
      report: {
        summary: 'Semana tranquila.',
        highlights: ['Estável'],
        risks: [{ equipment: 'Freezer 2', risk: 'Vibração', urgency: 'medium' }],
        actions: ['Chamar o técnico'],
        equipment: [{ name: 'Freezer 2', line: 'ok' }],
      },
    });
    expect(m.subject).toBe('[Sentinela] Relatório semanal: Padaria Centro (semana de 07/12/2026)');
    for (const part of [
      'Semana tranquila.',
      'Freezer 2 (urgência média): Vibração',
      'Chamar o técnico',
      'Freezer 2: ok',
      '/dashboard/sites/s1',
    ]) {
      expect(m.text).toContain(part);
    }
  });
});
