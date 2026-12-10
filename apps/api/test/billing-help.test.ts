import { describe, expect, it } from 'vitest';
import type { AiQueueProducer } from '../src/ai/queue.js';
import { HELP_PER_USER_HOUR, HelpRequestSchema, HelpService } from '../src/billing/help.service.js';
import {
  buildSupportMail,
  SupportService,
  SUPPORT_PER_USER_HOUR,
} from '../src/billing/support.service.js';
import { FakeProvider } from '../src/billing/fake.provider.js';
import { TestBillingController, testHooksEnabled } from '../src/billing/test-billing.controller.js';
import type { BillingPlatformStore } from '../src/billing/billing-platform.store.js';
import type { WebhookService } from '../src/billing/webhook.service.js';
import { Throttle } from '../src/common/throttle.js';
import type { Config } from '../src/config.js';
import type { MailerService } from '../src/notifications/mailer.service.js';
import { adminActor, MemDb, ownerActor, platformActor, seedTenant } from './billing-fakes.js';

const statusOf = async (p: Promise<unknown>): Promise<number> => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { getStatus(): number }).getStatus();
  }
};

describe('checkout help', () => {
  function setup() {
    const db = new MemDb();
    seedTenant(db);
    const queued: unknown[] = [];
    let down = false;
    const queue = {
      enqueueHelp: (job: unknown) => {
        queued.push(job);
        return down ? Promise.reject(new Error('redis down')) : Promise.resolve();
      },
    } as unknown as AiQueueProducer;
    return {
      db,
      queued,
      service: new HelpService(db.prisma, new Throttle(), queue),
      down: () => (down = true),
    };
  }

  it('stores the question as pending, queues a job for the tenant and audits it', async () => {
    const w = setup();
    const { id } = await w.service.ask(ownerActor(), {
      question: 'Quanto custa para 8 dispositivos?',
      quote: { sites: [{ name: 'Centro', equipment: [{ kind: 'freezer', count: 2 }] }] },
    });
    expect(w.queued).toEqual([{ tenantId: 't1', helpId: id }]);
    expect(w.db.rows('BillingHelp')).toMatchObject([
      { id, tenantId: 't1', status: 'pending', question: 'Quanto custa para 8 dispositivos?' },
    ]);
    expect(w.db.rows('AuditLog')).toMatchObject([{ action: 'billing.help', tenantId: 't1' }]);
  });

  it('polling shows pending, then the answer once the worker stored it', async () => {
    const w = setup();
    const { id } = await w.service.ask(ownerActor(), { question: 'Como funciona a cota?' });
    expect(await w.service.get(ownerActor(), id)).toMatchObject({
      status: 'pending',
      answer: null,
    });
    const row = w.db.rows('BillingHelp')[0]!;
    row['status'] = 'answered';
    row['answeredAt'] = new Date();
    row['answer'] = { answer: 'R$ 362,00.', confidence: 0.9, usedData: ['faixas'] };
    expect(await w.service.get(ownerActor(), id)).toMatchObject({
      status: 'answered',
      answer: { answer: 'R$ 362,00.' },
    });
  });

  it('an answer that does not fit the contract is withheld', async () => {
    const w = setup();
    const { id } = await w.service.ask(ownerActor(), { question: 'Como funciona a cota?' });
    const row = w.db.rows('BillingHelp')[0]!;
    row['status'] = 'answered';
    row['answer'] = { surprise: true };
    expect((await w.service.get(ownerActor(), id)).answer).toBeNull();
  });

  it('another tenant cannot read it (404), and neither can PLATFORM', async () => {
    const w = setup();
    const { id } = await w.service.ask(ownerActor(), { question: 'Como funciona a cota?' });
    expect(await statusOf(w.service.get(ownerActor('t2'), id))).toBe(404);
    expect(await statusOf(w.service.get(platformActor(), id))).toBe(404);
    expect(
      await statusOf(w.service.ask(platformActor(), { question: 'Como funciona a cota?' })),
    ).toBe(404);
  });

  it('a queue failure ends the question as failed instead of leaving it pending', async () => {
    const w = setup();
    w.down();
    const { id } = await w.service.ask(ownerActor(), { question: 'Como funciona a cota?' });
    expect(await w.service.get(ownerActor(), id)).toMatchObject({ status: 'failed', answer: null });
  });

  it('is limited to 10 questions per hour per user', async () => {
    const w = setup();
    let last = 0;
    for (let i = 0; i <= HELP_PER_USER_HOUR; i += 1) {
      last = await statusOf(w.service.ask(ownerActor(), { question: `Pergunta numero ${i}?` }));
    }
    expect(last).toBe(429);
    // another user is unaffected
    expect(
      await statusOf(
        w.service.ask(ownerActor('t1', { userId: 'o2' }), { question: 'Outra pergunta?' }),
      ),
    ).toBe(200);
  });

  it('the request schema bounds the question and the configurator', () => {
    expect(HelpRequestSchema.safeParse({ question: 'abc' }).success).toBe(false);
    expect(HelpRequestSchema.safeParse({ question: 'x'.repeat(501) }).success).toBe(false);
    expect(HelpRequestSchema.safeParse({ question: 'Pergunta valida?' }).success).toBe(true);
    expect(
      HelpRequestSchema.safeParse({ question: 'Pergunta valida?', quote: { sites: [] } }).success,
    ).toBe(false);
  });
});

describe('support request', () => {
  function setup(failMail = false) {
    const db = new MemDb();
    seedTenant(db);
    const sent: { to: string; subject: string; text: string }[] = [];
    const mailer = {
      sendMessage: (m: { to: string; subject: string; text: string }) => {
        if (failMail) return Promise.reject(new Error('smtp down'));
        sent.push(m);
        return Promise.resolve();
      },
    } as unknown as MailerService;
    const config = { leadsNotifyEmail: 'leads@sentinela.local' } as Config;
    return { db, sent, service: new SupportService(db.prisma, mailer, new Throttle(), config) };
  }
  const input = {
    subject: 'Preciso de nota fiscal',
    message: 'Gostaria de uma nota fiscal para a assinatura.',
  };

  it('stores the request for the tenant and e-mails the team', async () => {
    const w = setup();
    const out = await w.service.create(ownerActor(), input);
    expect(out.emailed).toBe(true);
    expect(w.db.rows('SupportRequest')).toMatchObject([
      { tenantId: 't1', userId: 'owner-t1', subject: input.subject, message: input.message },
    ]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatchObject({ to: 'leads@sentinela.local' });
    expect(w.sent[0]?.subject).toContain('Preciso de nota fiscal');
    expect(w.sent[0]?.text).toContain('Tenant One');
    expect(w.sent[0]?.text).toContain(input.message);
  });

  it('an ADMIN may ask too; PLATFORM may not', async () => {
    const w = setup();
    expect(await statusOf(w.service.create(adminActor(), input))).toBe(200);
    expect(await statusOf(w.service.create(platformActor(), input))).toBe(404);
  });

  it('a mail failure keeps the stored request and says it was not e-mailed', async () => {
    const w = setup(true);
    const out = await w.service.create(ownerActor(), input);
    expect(out.emailed).toBe(false);
    expect(w.db.rows('SupportRequest')).toHaveLength(1);
  });

  it('the subject line cannot carry a header injection', () => {
    const mail = buildSupportMail({
      tenantName: 'Padaria\nBcc: x@evil.test',
      userName: 'A\r\nB',
      userEmail: 'a@b.test',
      subject: 'Hi\r\nBcc: evil@example.test',
      message: 'm',
    });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.text.split('\n')[0]).toBe('Account: Padaria Bcc: x@evil.test');
  });

  it('is limited per user', async () => {
    const w = setup();
    let last = 0;
    for (let i = 0; i <= SUPPORT_PER_USER_HOUR; i += 1)
      last = await statusOf(w.service.create(ownerActor(), input));
    expect(last).toBe(429);
  });
});

describe('fake-provider test hooks', () => {
  const config = (provider: 'fake' | 'asaas', production: boolean) =>
    ({ billing: { provider }, production }) as unknown as Pick<Config, 'billing' | 'production'>;

  it('are enabled only with the fake provider outside production', () => {
    expect(testHooksEnabled(config('fake', false))).toBe(true);
    expect(testHooksEnabled(config('fake', true))).toBe(false);
    expect(testHooksEnabled(config('asaas', false))).toBe(false);
    expect(testHooksEnabled(config('asaas', true))).toBe(false);
  });

  it('every handler is a 404 when disabled, and never reaches the intake', async () => {
    const db = new MemDb();
    seedTenant(db);
    let ingested = 0;
    const controller = new TestBillingController(
      config('asaas', false) as Config,
      db.prisma,
      {
        ingest: () => ((ingested += 1), Promise.resolve({ duplicate: false, eventId: 'x' })),
      } as unknown as WebhookService,
      {} as BillingPlatformStore,
      new FakeProvider(),
    );
    expect(await statusOf(controller.emit({ tenantId: 't1', type: 'PAYMENT_CREATED' }))).toBe(404);
    expect(await statusOf(controller.event('x'))).toBe(404);
    expect(await statusOf(controller.calls())).toBe(404);
    expect(await statusOf(controller.clear())).toBe(404);
    expect(ingested).toBe(0);
  });

  it('when enabled it builds an Asaas-shaped event for the tenant subscription and ingests it', async () => {
    const db = new MemDb();
    seedTenant(db);
    const ingested: unknown[] = [];
    const controller = new TestBillingController(
      config('fake', false) as Config,
      db.prisma,
      {
        ingest: (body: unknown) => (
          ingested.push(body),
          Promise.resolve({ duplicate: false, eventId: 'row' })
        ),
      } as unknown as WebhookService,
      {} as BillingPlatformStore,
      new FakeProvider(),
    );
    const out = await controller.emit({
      tenantId: 't1',
      type: 'PAYMENT_CONFIRMED',
      paymentId: 'pay_9',
      valueCents: 36200,
      dueDate: '2026-12-13',
      eventId: 'evt_dup',
    });
    expect(out).toEqual({ eventId: 'evt_dup', duplicate: false });
    expect(ingested[0]).toMatchObject({
      id: 'evt_dup',
      event: 'PAYMENT_CONFIRMED',
      payment: { id: 'pay_9', subscription: 'sub_fake_t1', value: 362, dueDate: '2026-12-13' },
    });
    // a tenant with no subscription has nothing to emit for
    expect(await statusOf(controller.emit({ tenantId: 'nobody', type: 'PAYMENT_CREATED' }))).toBe(
      404,
    );
  });
});
