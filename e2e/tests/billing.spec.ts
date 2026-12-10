import { randomUUID } from 'node:crypto';
import { expect, request, test, type APIRequestContext } from '@playwright/test';
import {
  PricingSchema,
  ProvisionedDeviceSchema,
  QuoteSchema,
  SubscriptionViewSchema,
  type SubscriptionView,
} from '@sentinela/schemas';
import { anonymous, signedIn, users } from '../support/accounts';
import { assertFixtureMode } from '../support/ai-mode';
import { env } from '../support/env';

/**
 * Billing against the real stack with the in-process FAKE payment provider (BILLING_PROVIDER=fake):
 * no network, no Asaas. The fake plays the gateway through a PLATFORM-only test endpoint that sends
 * Asaas-shaped events through the same intake, queue and worker as the real webhook.
 *
 * Needs `make seed`. Works on a tenant it creates (and a device pool it sizes itself), so the
 * seeded tenants and the other suites are untouched.
 */

const WEBHOOK_TOKEN = process.env.ASAAS_WEBHOOK_TOKEN ?? 'dev-only-insecure-asaas-webhook-token';
const SESSION_PASSWORD = 'billing-owner-password';
const CUSTOMER = {
  name: 'Padaria Teste Cobranca',
  cpfCnpj: '12345678000199',
  email: 'cobranca@example.test',
};

interface MailpitSearch {
  messages: { ID: string; Subject: string }[];
}

async function mailTextFor(query: string, extract: RegExp): Promise<string> {
  // Plain client: Mailpit rejects API calls that carry a foreign Origin header.
  const ctx = await request.newContext();
  let found = '';
  await expect
    .poll(
      async () => {
        const res = await ctx.get(`${env.mailpitUrl}/api/v1/search`, { params: { query } });
        const { messages } = (await res.json()) as MailpitSearch;
        for (const m of messages) {
          const msg = await ctx.get(`${env.mailpitUrl}/api/v1/message/${m.ID}`);
          const { Text } = (await msg.json()) as { Text: string };
          const hit = Text.match(extract)?.[1];
          if (hit) found = hit;
        }
        return found;
      },
      { timeout: 20_000 },
    )
    .not.toBe('');
  await ctx.dispose();
  return found;
}

const inviteToken = (email: string) =>
  mailTextFor(`to:"${email}"`, /\/invite\?token=([A-Za-z0-9_-]+)/);

interface Cast {
  platform: APIRequestContext;
  owner: APIRequestContext;
  admin: APIRequestContext;
  anon: APIRequestContext;
  tenantId: string;
  siteA: string;
  siteB: string;
  nameA: string;
  nameB: string;
}
const w = {} as Cast;

async function view(ctx: APIRequestContext): Promise<SubscriptionView> {
  const res = await ctx.get('/api/billing');
  expect(res.status()).toBe(200);
  return SubscriptionViewSchema.parse(await res.json());
}

/** Plays the payment provider: sends one event for the tenant's subscription and waits for the worker. */
async function emit(
  type: string,
  o: {
    paymentId?: string;
    valueCents?: number;
    dueDate?: string;
    eventId?: string;
    dateCreated?: string;
  } = {},
): Promise<{ eventId: string; duplicate: boolean }> {
  const res = await w.platform.post('/api/test/billing/events', {
    data: { tenantId: w.tenantId, type, ...o },
  });
  expect(res.status(), await res.text()).toBe(200);
  const out = (await res.json()) as { eventId: string; duplicate: boolean };
  await expect
    .poll(
      async () => {
        const r = await w.platform.get(`/api/test/billing/events/${out.eventId}`);
        return ((await r.json()) as { processed: boolean }).processed;
      },
      { timeout: 20_000, message: `worker did not process ${type}` },
    )
    .toBe(true);
  return out;
}

async function gatewayCalls(): Promise<{ method: string; args: Record<string, unknown> }[]> {
  const res = await w.platform.get('/api/test/billing/calls');
  expect(res.status()).toBe(200);
  return ((await res.json()) as { calls: { method: string; args: Record<string, unknown> }[] })
    .calls;
}

/** Provisions a device and tries to claim it into `siteId`; returns the claim response. */
async function claim(siteId: string, name: string) {
  const prov = await w.platform.post('/api/platform/devices', {
    data: { probeCount: 1, hasDoor: false },
  });
  expect(prov.status()).toBe(201);
  const device = ProvisionedDeviceSchema.parse(await prov.json());
  return w.owner.post('/api/devices/claim', {
    data: { deviceId: device.deviceId, claimCode: device.claimCode, siteId, name },
  });
}

const dayFromNow = (days: number): string =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

test.describe.serial('billing (fake provider)', () => {
  test.beforeAll(async () => {
    w.anon = await anonymous();
    w.platform = await signedIn(users.platform);
    // Never run against a real gateway: the test endpoints exist only with the fake.
    const probe = await w.platform.get('/api/test/billing/calls');
    expect(
      probe.status(),
      'the stack must run with BILLING_PROVIDER=fake (make e2e sets it); this suite never uses Asaas',
    ).toBe(200);
    await w.platform.delete('/api/test/billing/calls');

    // A fresh tenant, invited the way a real customer is.
    const unique = randomUUID().slice(0, 8);
    const ownerEmail = `owner-billing-${unique}@example.test`;
    const created = await w.platform.post('/api/platform/tenants', {
      data: { name: `Cobranca ${unique}`, slug: `cobranca-${unique}`, ownerEmail },
    });
    expect(created.status()).toBe(201);
    w.tenantId = ((await created.json()) as { id: string }).id;
    const token = await inviteToken(ownerEmail);
    const accepted = await w.anon.post('/api/invitations/accept', {
      data: { token, name: 'Dona Cobranca', password: SESSION_PASSWORD },
    });
    expect(accepted.status()).toBe(201);
    w.owner = await signedIn(ownerEmail, SESSION_PASSWORD);

    w.nameA = `Centro ${unique}`;
    w.nameB = `Jardins ${unique}`;
    const a = await w.owner.post('/api/sites', { data: { name: w.nameA } });
    const b = await w.owner.post('/api/sites', { data: { name: w.nameB } });
    expect([a.status(), b.status()]).toEqual([201, 201]);
    w.siteA = ((await a.json()) as { id: string }).id;
    w.siteB = ((await b.json()) as { id: string }).id;

    const adminEmail = `admin-billing-${unique}@example.test`;
    const invited = await w.owner.post('/api/invitations', {
      data: { email: adminEmail, role: 'ADMIN', siteIds: [w.siteA] },
    });
    expect(invited.status()).toBe(201);
    const adminAccepted = await w.anon.post('/api/invitations/accept', {
      data: {
        token: await inviteToken(adminEmail),
        name: 'Admin Cobranca',
        password: SESSION_PASSWORD,
      },
    });
    expect(adminAccepted.status()).toBe(201);
    w.admin = await signedIn(adminEmail, SESSION_PASSWORD);
  });

  test.afterAll(async () => {
    for (const ctx of [w.platform, w.owner, w.admin, w.anon]) await ctx?.dispose();
  });

  test('the price list and the quote are public; the quote follows the marginal tiers', async () => {
    const pricing = PricingSchema.parse(await (await w.anon.get('/api/public/pricing')).json());
    expect(pricing.tiers[0]).toMatchObject({ from: 1, unitCents: 4900 });
    expect(pricing.illustrative).toBe(true);

    const res = await w.anon.post('/api/public/quote', {
      data: {
        sites: [
          {
            name: 'Centro',
            equipment: [
              { kind: 'cold_room', count: 1 },
              { kind: 'freezer', count: 2 },
            ],
          },
          { name: 'Jardins', equipment: [{ kind: 'display_fridge', count: 5 }] },
        ],
      },
    });
    expect(res.status()).toBe(200);
    const quote = QuoteSchema.parse(await res.json());
    expect(quote.devices).toBe(8);
    expect(quote.monthlyCents).toBe(5 * 4900 + 3 * 3900);
    expect(quote.perSite).toEqual([
      { name: 'Centro', devices: 3 },
      { name: 'Jardins', devices: 5 },
    ]);
    expect((await w.anon.post('/api/public/quote', { data: { sites: [] } })).status()).toBe(422);
  });

  test('before any subscription the pilot pool decides: a new tenant cannot claim, PLATFORM can open slots', async () => {
    const before = await view(w.owner);
    expect(before).toMatchObject({ status: 'NONE', quantity: 0, monthlyCents: 0, invoices: [] });

    const refused = await claim(w.siteA, 'Sem cota');
    expect(refused.status()).toBe(409);
    expect(((await refused.json()) as { message: string }).message).toMatch(/POOL_FULL/);

    // the pool is PLATFORM's to set; an owner cannot
    const path = `/api/platform/tenants/${w.tenantId}/pilot-pool`;
    expect((await w.owner.put(path, { data: { devices: 1 } })).status()).toBe(403);
    expect((await w.platform.put(path, { data: { devices: 1 } })).status()).toBe(200);
    expect((await claim(w.siteA, 'Piloto 1')).status()).toBe(201);
    expect((await claim(w.siteB, 'Piloto 2')).status()).toBe(409);
    expect((await w.platform.put(path, { data: { devices: 0 } })).status()).toBe(200);
  });

  test('an admin has no billing access but sees the status notice', async () => {
    for (const [method, path] of [
      ['get', '/api/billing'],
      ['post', '/api/billing/checkout'],
      ['put', '/api/billing/quantity'],
      ['put', '/api/billing/allocations'],
      ['post', '/api/billing/cancel'],
      ['post', '/api/billing/help'],
    ] as const) {
      const res = await w.admin[method](path, { data: {} });
      expect(res.status(), `${method} ${path}`).toBe(403);
    }
    const notice = await w.admin.get('/api/billing/notice');
    expect(notice.status()).toBe(200);
    expect(await notice.json()).toEqual({ subscriptionStatus: 'NONE' });
    // the support form is open to owners and admins
    const support = await w.admin.post('/api/billing/support', {
      data: { subject: 'Duvida do admin', message: 'Uma pergunta feita por um administrador.' },
    });
    expect(support.status()).toBe(201);
  });

  test('checkout creates a PENDING subscription at the gateway; a second one is refused', async () => {
    const res = await w.owner.post('/api/billing/checkout', {
      data: {
        quantity: 4,
        allocations: [
          { siteId: w.siteA, devices: 2 },
          { siteId: w.siteB, devices: 2 },
        ],
        billingType: 'UNDEFINED',
        customer: CUSTOMER,
      },
    });
    expect(res.status(), await res.text()).toBe(201);
    const v = SubscriptionViewSchema.parse(await res.json());
    expect(v).toMatchObject({
      status: 'PENDING',
      quantity: 4,
      monthlyCents: 4 * 4900,
      chargedCents: 4 * 4900,
      invoices: [],
    });
    expect(v.nextDueDate).toBe(dayFromNow(3));
    expect(v.allocations.map((a) => [a.siteName, a.devices])).toEqual(
      [
        [w.nameA, 2],
        [w.nameB, 2],
      ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    );

    const calls = await gatewayCalls();
    expect(calls.map((c) => c.method)).toEqual(['createCustomer', 'createSubscription']);
    expect(calls[1]?.args).toMatchObject({
      value: 196,
      cycle: 'MONTHLY',
      billingType: 'UNDEFINED',
      externalReference: w.tenantId,
    });

    expect(
      (
        await w.owner.post('/api/billing/checkout', {
          data: {
            quantity: 1,
            allocations: [],
            billingType: 'PIX',
            customer: CUSTOMER,
          },
        })
      ).status(),
    ).toBe(409);
    expect((await gatewayCalls()).length).toBe(2);
  });

  test('payment events activate the subscription and the invoice carries the per-site breakdown', async () => {
    await emit('PAYMENT_CREATED', {
      paymentId: 'pay_e2e_1',
      valueCents: 19600,
      dueDate: dayFromNow(3),
    });
    let v = await view(w.owner);
    expect(v.status).toBe('PENDING');
    expect(v.invoices).toHaveLength(1);
    expect(v.invoices[0]).toMatchObject({ status: 'PENDING', valueCents: 19600 });
    expect(v.invoices[0]?.paymentUrl).toMatch(/^https:\/\//);

    await emit('PAYMENT_CONFIRMED', {
      paymentId: 'pay_e2e_1',
      valueCents: 19600,
      dueDate: dayFromNow(3),
    });
    v = await view(w.owner);
    expect(v.status).toBe('ACTIVE');
    expect(v.invoices).toHaveLength(1);
    expect(v.invoices[0]).toMatchObject({ status: 'CONFIRMED' });
    expect(
      [...(v.invoices[0]?.perSite ?? [])].sort((a, b) => a.siteName.localeCompare(b.siteName)),
    ).toEqual(
      [
        { siteName: w.nameA, devices: 2 },
        { siteName: w.nameB, devices: 2 },
      ].sort((a, b) => a.siteName.localeCompare(b.siteName)),
    );
    // the tenant itself is untouched by billing
    expect((await w.owner.get('/api/me')).status()).toBe(200);
  });

  test('a duplicate webhook has no second effect', async () => {
    const first = await emit('PAYMENT_RECEIVED', {
      paymentId: 'pay_e2e_1',
      valueCents: 19600,
      dueDate: dayFromNow(3),
      eventId: `evt_dup_${randomUUID().slice(0, 8)}`,
    });
    const again = await w.platform.post('/api/test/billing/events', {
      data: {
        tenantId: w.tenantId,
        type: 'PAYMENT_RECEIVED',
        paymentId: 'pay_e2e_1',
        valueCents: 19600,
        dueDate: dayFromNow(3),
        eventId: first.eventId,
      },
    });
    expect(again.status()).toBe(200);
    expect(((await again.json()) as { duplicate: boolean }).duplicate).toBe(true);
    const v = await view(w.owner);
    expect(v.invoices).toHaveLength(1);
    expect(v.invoices[0]?.status).toBe('RECEIVED');
    expect(v.status).toBe('ACTIVE');
  });

  test('the public webhook endpoint needs the shared token and no Origin', async () => {
    const api = await request.newContext({ baseURL: env.apiUrl });
    const body = {
      id: `evt_real_${randomUUID().slice(0, 8)}`,
      event: 'PAYMENT_RECEIVED',
      dateCreated: '2026-12-10 10:00:00',
      payment: { id: 'pay_nobody', subscription: 'sub_nobody', value: 49, dueDate: '2026-12-13' },
    };
    const wrong = await api.post('/api/webhooks/asaas', {
      data: body,
      headers: { 'asaas-access-token': 'not-the-token-at-all-0000' },
    });
    const missing = await api.post('/api/webhooks/asaas', { data: body });
    const empty = await api.post('/api/webhooks/asaas', {
      data: body,
      headers: { 'asaas-access-token': '' },
    });
    expect([wrong.status(), missing.status(), empty.status()]).toEqual([401, 401, 401]);
    expect(new Set([await wrong.text(), await missing.text(), await empty.text()]).size).toBe(1);

    // right token: accepted, stored, answered at once; the unknown tenant is recorded, not applied
    const ok = await api.post('/api/webhooks/asaas', {
      data: body,
      headers: { 'asaas-access-token': WEBHOOK_TOKEN },
    });
    expect(ok.status()).toBe(200);
    expect(await ok.json()).toEqual({ received: true });
    await expect
      .poll(
        async () => {
          const r = await w.platform.get(`/api/test/billing/events/${body.id}`);
          return r.status() === 200 ? await r.json() : null;
        },
        { timeout: 20_000 },
      )
      .toEqual({ processed: true, error: 'unknown_tenant' });
    // a redelivery is a 200 again, and an unknown event type is stored and ignored
    expect(
      (
        await api.post('/api/webhooks/asaas', {
          data: body,
          headers: { 'asaas-access-token': WEBHOOK_TOKEN },
        })
      ).status(),
    ).toBe(200);
    expect(
      (
        await api.post('/api/webhooks/asaas', {
          data: {
            id: `evt_new_${randomUUID().slice(0, 8)}`,
            event: 'SOMETHING_NEW',
            anything: [1],
          },
          headers: { 'asaas-access-token': WEBHOOK_TOKEN },
        })
      ).status(),
    ).toBe(200);
    // a body that is not an event is refused after authentication
    expect(
      (
        await api.post('/api/webhooks/asaas', {
          data: { nope: true },
          headers: { 'asaas-access-token': WEBHOOK_TOKEN },
        })
      ).status(),
    ).toBe(422);
    await api.dispose();
  });

  test('increasing the quantity updates the gateway; allocations over the quantity are refused', async () => {
    await w.platform.delete('/api/test/billing/calls');
    const res = await w.owner.put('/api/billing/quantity', { data: { quantity: 6 } });
    expect(res.status(), await res.text()).toBe(200);
    const v = SubscriptionViewSchema.parse(await res.json());
    expect(v).toMatchObject({
      quantity: 6,
      scheduledQuantity: null,
      monthlyCents: 5 * 4900 + 3900,
      chargedCents: 5 * 4900 + 3900, // the gateway confirmed the new amount
    });
    const calls = await gatewayCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'updateSubscriptionValue',
      args: { id: `sub_fake_${w.tenantId}`, value: 284, updatePendingPayments: true },
    });

    const over = await w.owner.put('/api/billing/allocations', {
      data: {
        allocations: [
          { siteId: w.siteA, devices: 4 },
          { siteId: w.siteB, devices: 3 },
        ],
      },
    });
    expect(over.status()).toBe(409);
    // the price and the gateway do not move when devices are reallocated
    const ok = await w.owner.put('/api/billing/allocations', {
      data: {
        allocations: [
          { siteId: w.siteA, devices: 4 },
          { siteId: w.siteB, devices: 2 },
        ],
      },
    });
    expect(ok.status()).toBe(200);
    expect((await gatewayCalls()).length).toBe(1);
    expect((await view(w.owner)).monthlyCents).toBe(28400);
  });

  test('a claim needs a free slot in the site allocation (POOL_FULL), reallocation frees one', async () => {
    // site A is allocated 4 devices and already holds the one claimed from the pilot pool earlier
    for (let i = 1; i <= 3; i += 1) {
      expect((await claim(w.siteA, `Camara ${i}`)).status()).toBe(201);
    }
    const full = await claim(w.siteA, 'Camara 4');
    expect(full.status()).toBe(409);
    expect(((await full.json()) as { message: string }).message).toMatch(/^POOL_FULL/);

    const v = await view(w.owner);
    expect(v.claimedDevices).toBe(4);
    // an allocation below what a site holds, and a decrease below what is claimed, are 409
    expect(
      (
        await w.owner.put('/api/billing/allocations', {
          data: {
            allocations: [
              { siteId: w.siteA, devices: 3 },
              { siteId: w.siteB, devices: 2 },
            ],
          },
        })
      ).status(),
    ).toBe(409);
    expect((await w.owner.put('/api/billing/quantity', { data: { quantity: 3 } })).status()).toBe(
      409,
    );
  });

  test('a decrease is scheduled for the next cycle: the pool and the gateway stay as they are', async () => {
    const before = (await gatewayCalls()).length;
    const res = await w.owner.put('/api/billing/quantity', { data: { quantity: 5 } });
    expect(res.status()).toBe(200);
    const v = SubscriptionViewSchema.parse(await res.json());
    expect(v).toMatchObject({ quantity: 6, scheduledQuantity: 5 });
    expect((await gatewayCalls()).length).toBe(before);
    // asking for the current quantity again withdraws the decrease
    const back = SubscriptionViewSchema.parse(
      await (await w.owner.put('/api/billing/quantity', { data: { quantity: 6 } })).json(),
    );
    expect(back.scheduledQuantity).toBeNull();
  });

  test('OVERDUE shows a notice to everyone and nothing stops working', async () => {
    // the charge of the next cycle goes overdue (no newer charge has been paid)
    await emit('PAYMENT_CREATED', {
      paymentId: 'pay_e2e_2',
      valueCents: 28400,
      dueDate: dayFromNow(33),
    });
    await emit('PAYMENT_OVERDUE', {
      paymentId: 'pay_e2e_2',
      valueCents: 28400,
      dueDate: dayFromNow(33),
    });
    expect((await view(w.owner)).status).toBe('OVERDUE');
    const notice = await w.admin.get('/api/billing/notice');
    expect(await notice.json()).toEqual({ subscriptionStatus: 'OVERDUE' });
    // the admin still sees no amounts and cannot reach billing
    expect((await w.admin.get('/api/billing')).status()).toBe(403);
    // the account, its devices and new claims keep working
    expect((await w.owner.get('/api/me')).status()).toBe(200);
    expect((await w.owner.get('/api/devices')).status()).toBe(200);
    expect((await claim(w.siteB, 'Durante atraso')).status()).toBe(201);

    await emit('PAYMENT_RECEIVED', {
      paymentId: 'pay_e2e_2',
      valueCents: 28400,
      dueDate: dayFromNow(33),
    });
    expect((await view(w.owner)).status).toBe('ACTIVE');
    // out of order: the OVERDUE of an OLDER charge arrives after a newer one was paid; the invoice
    // is marked, the account is not flipped back
    await emit('PAYMENT_CREATED', {
      paymentId: 'pay_e2e_old',
      valueCents: 19600,
      dueDate: dayFromNow(-30),
    });
    await emit('PAYMENT_OVERDUE', {
      paymentId: 'pay_e2e_old',
      valueCents: 19600,
      dueDate: dayFromNow(-30),
    });
    const v = await view(w.owner);
    expect(v.invoices.find((i) => i.dueDate === dayFromNow(-30))?.status).toBe('OVERDUE');
    expect(v.status).toBe('ACTIVE');
    expect(await (await w.admin.get('/api/billing/notice')).json()).toEqual({
      subscriptionStatus: 'ACTIVE',
    });
  });

  test('the help assistant answers from the price list; the support form reaches the team', async () => {
    await assertFixtureMode(); // never the paid API
    const asked = await w.owner.post('/api/billing/help', {
      data: { question: 'Quanto custa para 8 dispositivos?' },
    });
    expect(asked.status()).toBe(202);
    const { id } = (await asked.json()) as { id: string };
    await expect
      .poll(
        async () =>
          ((await (await w.owner.get(`/api/billing/help/${id}`)).json()) as { status: string })
            .status,
        {
          timeout: 30_000,
        },
      )
      .toBe('answered');
    const answer = (await (await w.owner.get(`/api/billing/help/${id}`)).json()) as {
      answer: { answer: string };
    };
    expect(answer.answer.answer).toContain('R$ 362,00');
    // another tenant cannot read it
    const fresh = await signedIn(users.freshOwner);
    expect((await fresh.get(`/api/billing/help/${id}`)).status()).toBe(404);
    await fresh.dispose();

    const subject = `Pedido ${randomUUID().slice(0, 8)}`;
    const support = await w.owner.post('/api/billing/support', {
      data: { subject, message: 'Preciso de uma condicao especial de pagamento.' },
    });
    expect(support.status()).toBe(201);
    const text = await mailTextFor(
      `to:"${env.leadsNotifyEmail}" subject:"${subject}"`,
      /(Preciso de uma condicao especial[^\n]*)/,
    );
    expect(text).toContain('condicao especial');
  });

  test('another tenant sees none of this and cannot act on it', async () => {
    const fresh = await signedIn(users.freshOwner);
    const theirs = SubscriptionViewSchema.parse(await (await fresh.get('/api/billing')).json());
    expect(
      theirs.invoices.every((i) => i.perSite.every((p) => !p.siteName.includes(w.nameA))),
    ).toBe(true);
    expect(theirs.allocations.map((a) => a.siteId)).not.toContain(w.siteA);
    const grab = await fresh.put('/api/billing/allocations', {
      data: { allocations: [{ siteId: w.siteA, devices: 1 }] },
    });
    expect([404, 409]).toContain(grab.status()); // 409 if Fresh has no subscription; never a change
    expect(grab.status()).not.toBe(200);
    // the owner of the new tenant cannot touch the test endpoints, nor PLATFORM routes
    expect((await w.owner.get('/api/test/billing/calls')).status()).toBe(403);
    expect((await w.owner.put('/api/platform/pricing', { data: {} })).status()).toBe(403);
    await fresh.dispose();
  });

  test('PLATFORM edits the price list (audited, validated); the quote follows; restored after', async () => {
    const original = PricingSchema.parse(await (await w.anon.get('/api/public/pricing')).json());
    try {
      const bad = await w.platform.put('/api/platform/pricing', {
        data: { ...original, tiers: [{ from: 2, to: null, unitCents: 100 }] },
      });
      expect(bad.status()).toBe(422);
      const changed = await w.platform.put('/api/platform/pricing', {
        data: { ...original, illustrative: true, tiers: [{ from: 1, to: null, unitCents: 5000 }] },
      });
      expect(changed.status(), await changed.text()).toBe(200);
      const quote = QuoteSchema.parse(
        await (
          await w.anon.post('/api/public/quote', {
            data: { sites: [{ name: 'X', equipment: [{ kind: 'freezer', count: 3 }] }] },
          })
        ).json(),
      );
      expect(quote.monthlyCents).toBe(15000);
    } finally {
      const back = await w.platform.put('/api/platform/pricing', { data: original });
      expect(back.status()).toBe(200);
    }
    expect(PricingSchema.parse(await (await w.anon.get('/api/public/pricing')).json())).toEqual(
      original,
    );
  });

  test('cancelling stops the charges but not the account; a late payment does not revive it', async () => {
    await w.platform.delete('/api/test/billing/calls');
    const res = await w.owner.post('/api/billing/cancel');
    expect(res.status(), await res.text()).toBe(200);
    expect(SubscriptionViewSchema.parse(await res.json()).status).toBe('CANCELED');
    expect((await gatewayCalls()).map((c) => c.method)).toEqual(['cancelSubscription']);
    // alarms and e-mails depend on the tenant, which billing never changes
    const me = (await (await w.owner.get('/api/me')).json()) as { tenant: { status: string } };
    expect(me.tenant.status).toBe('ACTIVE');
    expect((await w.owner.get('/api/devices')).status()).toBe(200);
    expect((await w.owner.post('/api/billing/cancel')).status()).toBe(409);

    await emit('PAYMENT_RECEIVED', {
      paymentId: 'pay_e2e_3',
      valueCents: 1,
      dueDate: dayFromNow(0),
    });
    expect((await view(w.owner)).status).toBe('CANCELED');
    expect(await (await w.admin.get('/api/billing/notice')).json()).toEqual({
      subscriptionStatus: 'CANCELED',
    });
  });
});
