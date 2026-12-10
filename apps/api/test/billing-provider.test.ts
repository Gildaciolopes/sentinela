import { describe, expect, it, vi } from 'vitest';
import { AsaasProvider, type FetchLike } from '../src/billing/asaas.provider.js';
import {
  ASAAS_SANDBOX_URL,
  loadBillingConfig,
  isSandboxUrl,
} from '../src/billing/billing-config.js';
import {
  FakeProvider,
  fakeWebhookPayload,
  MemoryCallRecorder,
} from '../src/billing/fake.provider.js';
import { sanitizeProviderMessage, toHttpError } from '../src/billing/provider-errors.js';
import { createPaymentProvider } from '../src/billing/provider.factory.js';
import {
  centsToReais,
  httpsUrlOrNull,
  ProviderError,
  reaisToCents,
} from '../src/billing/provider.js';

const KEY = 'sk-test-secret-key-do-not-log-1234567890';

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function asaas(respond: (c: Captured) => { status: number; body?: unknown } | Error) {
  const calls: Captured[] = [];
  const fetchFn: FetchLike = (url, init) => {
    const c: Captured = {
      url,
      method: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(c);
    const r = respond(c);
    if (r instanceof Error) return Promise.reject(r);
    return Promise.resolve({
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: () => Promise.resolve(r.body === undefined ? '' : JSON.stringify(r.body)),
    });
  };
  const provider = new AsaasProvider({
    baseUrl: `${ASAAS_SANDBOX_URL}/`,
    apiKey: KEY,
    fetch: fetchFn,
  });
  return { provider, calls };
}

describe('money conversion', () => {
  it('cents become reais with two decimals, exactly', () => {
    expect(centsToReais(4900)).toBe(49);
    expect(centsToReais(4990)).toBe(49.9);
    expect(centsToReais(12345)).toBe(123.45);
    expect(centsToReais(1)).toBe(0.01);
    expect(centsToReais(0)).toBe(0);
    expect(centsToReais(36200)).toBe(362);
  });

  it('refuses fractions and negatives', () => {
    expect(() => centsToReais(10.5)).toThrow(RangeError);
    expect(() => centsToReais(-1)).toThrow(RangeError);
  });

  it('reais from the gateway round to the nearest cent', () => {
    expect(reaisToCents(49.9)).toBe(4990);
    expect(reaisToCents(0.1 + 0.2)).toBe(30);
    expect(reaisToCents(362)).toBe(36200);
  });
});

describe('AsaasProvider request shapes', () => {
  it('creates a customer: POST /customers with the access_token header', async () => {
    const { provider, calls } = asaas(() => ({ status: 200, body: { id: 'cus_1' } }));
    const out = await provider.createCustomer({
      name: 'Padaria Fresh',
      cpfCnpj: '12345678000199',
      email: 'dono@fresh.test',
      externalReference: 'tenant-1',
    });
    expect(out).toEqual({ id: 'cus_1' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'https://api-sandbox.asaas.com/v3/customers',
      method: 'POST',
      body: {
        name: 'Padaria Fresh',
        cpfCnpj: '12345678000199',
        email: 'dono@fresh.test',
        externalReference: 'tenant-1',
      },
    });
    expect(calls[0]?.headers['access_token']).toBe(KEY);
    expect(calls[0]?.headers['content-type']).toBe('application/json');
    // the API key is a header only, never part of the URL or the body
    expect(calls[0]?.url).not.toContain(KEY);
    expect(JSON.stringify(calls[0]?.body)).not.toContain(KEY);
  });

  it('creates a subscription: value in reais, MONTHLY, externalReference = tenant', async () => {
    const { provider, calls } = asaas(() => ({ status: 200, body: { id: 'sub_9' } }));
    const out = await provider.createSubscription({
      customerId: 'cus_1',
      billingType: 'UNDEFINED',
      valueCents: 36200,
      nextDueDate: '2026-12-13',
      description: 'Sentinela, 8 dispositivos',
      externalReference: 'tenant-1',
      reference: 'row_1',
    });
    expect(out).toEqual({ id: 'sub_9' });
    expect(calls[0]).toMatchObject({
      url: 'https://api-sandbox.asaas.com/v3/subscriptions',
      method: 'POST',
      body: {
        customer: 'cus_1',
        billingType: 'UNDEFINED',
        value: 362,
        nextDueDate: '2026-12-13',
        cycle: 'MONTHLY',
        description: 'Sentinela, 8 dispositivos (ref row_1)',
        externalReference: 'tenant-1',
      },
    });
  });

  it('sends cents with a fraction as reais with two decimals', async () => {
    const { provider, calls } = asaas(() => ({ status: 200, body: { id: 'sub_9' } }));
    await provider.createSubscription({
      customerId: 'c',
      billingType: 'PIX',
      valueCents: 4990,
      nextDueDate: '2026-12-13',
      description: 'd',
      externalReference: 't',
      reference: 'r',
    });
    expect((calls[0]?.body as { value: number }).value).toBe(49.9);
  });

  it('updates the value with PUT /subscriptions/{id} and updatePendingPayments', async () => {
    const { provider, calls } = asaas(() => ({ status: 200, body: {} }));
    await provider.updateSubscriptionValue('sub_9', 45700, true);
    await provider.updateSubscriptionValue('sub_9', 45700, false);
    expect(calls[0]).toMatchObject({
      url: 'https://api-sandbox.asaas.com/v3/subscriptions/sub_9',
      method: 'PUT',
      body: { value: 457, updatePendingPayments: true },
    });
    expect(calls[1]?.body).toEqual({ value: 457, updatePendingPayments: false });
  });

  it('cancels with DELETE and reads a payment page with GET', async () => {
    const { provider, calls } = asaas((c) =>
      c.method === 'GET'
        ? { status: 200, body: { id: 'pay_1', invoiceUrl: 'https://sandbox.asaas.com/i/pay_1' } }
        : { status: 200, body: { deleted: true } },
    );
    await provider.cancelSubscription('sub_9');
    expect(calls[0]).toMatchObject({
      url: 'https://api-sandbox.asaas.com/v3/subscriptions/sub_9',
      method: 'DELETE',
    });
    expect(await provider.getPaymentUrl('pay_1')).toBe('https://sandbox.asaas.com/i/pay_1');
  });

  it('encodes ids in the path', async () => {
    const { provider, calls } = asaas(() => ({ status: 200, body: {} }));
    await provider.cancelSubscription('a/b?c');
    expect(calls[0]?.url).toBe('https://api-sandbox.asaas.com/v3/subscriptions/a%2Fb%3Fc');
  });

  it('a response without an id is an error, not an undefined id', async () => {
    const { provider } = asaas(() => ({ status: 200, body: { object: 'customer' } }));
    await expect(
      provider.createCustomer({
        name: 'x',
        cpfCnpj: '1',
        email: 'e@e.test',
        externalReference: 't',
      }),
    ).rejects.toBeInstanceOf(ProviderError);
  });
});

describe('AsaasProvider errors never leak the key', () => {
  const customer = { name: 'x', cpfCnpj: '12345678900', email: 'e@e.test', externalReference: 't' };

  it('an API error carries status and descriptions but not the key', async () => {
    const { provider } = asaas(() => ({
      status: 400,
      body: {
        errors: [{ code: 'invalid_cpfCnpj', description: 'O CPF/CNPJ informado é inválido.' }],
      },
    }));
    const error = await provider.createCustomer(customer).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    const e = error as ProviderError;
    expect(e.status).toBe(400);
    expect(e.descriptions).toEqual(['O CPF/CNPJ informado é inválido.']);
    expect(e.transient).toBe(false);
    for (const text of [e.message, e.stack ?? '', JSON.stringify(e)]) {
      expect(text).not.toContain(KEY);
    }
    expect(e.message).toBe('Asaas POST /customers failed with 400');
  });

  it('a 401 from the gateway does not echo the key and is not a user validation error', async () => {
    const { provider } = asaas(() => ({
      status: 401,
      body: { errors: [{ description: 'invalid' }] },
    }));
    const e = (await provider.createCustomer(customer).catch((x: unknown) => x)) as ProviderError;
    expect(e.status).toBe(401);
    expect(JSON.stringify(toHttpError(e))).not.toContain(KEY);
    expect((toHttpError(e) as { getStatus(): number }).getStatus()).toBe(502);
  });

  it('5xx and 429 are transient, other 4xx are not', async () => {
    for (const [status, transient] of [
      [500, true],
      [503, true],
      [429, true],
      [404, false],
      [422, false],
    ] as const) {
      const { provider } = asaas(() => ({ status, body: {} }));
      const e = (await provider.cancelSubscription('s').catch((x: unknown) => x)) as ProviderError;
      expect(e.transient, String(status)).toBe(transient);
    }
  });

  it('a network failure names the call only (the cause may echo the URL or headers)', async () => {
    const { provider } = asaas(() => new Error(`connect ECONNREFUSED with access_token ${KEY}`));
    const e = (await provider.createCustomer(customer).catch((x: unknown) => x)) as ProviderError;
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.transient).toBe(true);
    expect(e.message).toBe('Asaas POST /customers could not be reached');
    expect(e.message).not.toContain(KEY);
  });

  it('a non-JSON error page does not crash the adapter', async () => {
    const fetchFn: FetchLike = () =>
      Promise.resolve({
        ok: false,
        status: 502,
        text: () => Promise.resolve('<html>Bad gateway</html>'),
      });
    const provider = new AsaasProvider({ baseUrl: ASAAS_SANDBOX_URL, apiKey: KEY, fetch: fetchFn });
    const e = (await provider.cancelSubscription('s').catch((x: unknown) => x)) as ProviderError;
    expect(e.status).toBe(502);
    expect(e.descriptions).toEqual([]);
  });

  it('the key is not an enumerable property and is never written to the console', async () => {
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const { provider } = asaas(() => ({ status: 500, body: {} }));
    await provider.createCustomer(customer).catch(() => undefined);
    expect(JSON.stringify(provider)).not.toContain(KEY);
    expect(Object.values(provider as unknown as Record<string, unknown>).join('|')).not.toContain(
      KEY,
    );
    for (const s of spies) {
      expect(JSON.stringify(s.mock.calls)).not.toContain(KEY);
      s.mockRestore();
    }
  });

  it('gateway refusals of the data become 422, everything else a generic 502', () => {
    const refused = toHttpError(new ProviderError('x', 400, ['O CPF/CNPJ informado é inválido.']));
    expect((refused as { getStatus(): number }).getStatus()).toBe(422);
    const down = toHttpError(new ProviderError('x', 503, [], true));
    expect((down as { getStatus(): number }).getStatus()).toBe(502);
    expect(JSON.stringify((down as { getResponse(): unknown }).getResponse())).not.toMatch(/Asaas/);
    const other = new Error('boom');
    expect(toHttpError(other)).toBe(other);
  });
});

describe('FakeProvider', () => {
  it('has deterministic ids and records every call', async () => {
    const recorder = new MemoryCallRecorder();
    const fake = new FakeProvider(recorder);
    const c = await fake.createCustomer({
      name: 'n',
      cpfCnpj: '1',
      email: 'e@e.test',
      externalReference: 'tenant-1',
    });
    const s = await fake.createSubscription({
      customerId: c.id,
      billingType: 'UNDEFINED',
      valueCents: 4900,
      nextDueDate: '2026-12-13',
      description: 'd',
      externalReference: 'tenant-1',
      reference: 'row_1',
    });
    expect(c.id).toBe('cus_fake_tenant-1');
    expect(s.id).toBe('sub_fake_tenant-1');
    await fake.updateSubscriptionValue(s.id, 9800, true);
    await fake.cancelSubscription(s.id);
    const calls = await fake.calls();
    expect(calls.map((x) => x.method)).toEqual([
      'createCustomer',
      'createSubscription',
      'updateSubscriptionValue',
      'cancelSubscription',
    ]);
    expect(calls[2]?.args).toEqual({
      id: 'sub_fake_tenant-1',
      value: 98,
      updatePendingPayments: true,
    });
    expect(await fake.getPaymentUrl('pay_1')).toMatch(/^https:\/\//);
  });

  it('builds webhook bodies shaped like Asaas for payments and subscriptions', () => {
    const payment = fakeWebhookPayload({
      eventId: 'e1',
      type: 'PAYMENT_CREATED',
      subscriptionId: 'sub_fake_t',
      tenantId: 't',
      paymentId: 'pay_1',
      valueCents: 4900,
      dueDate: '2026-12-13',
    });
    expect(payment).toMatchObject({
      id: 'e1',
      event: 'PAYMENT_CREATED',
      payment: { id: 'pay_1', subscription: 'sub_fake_t', value: 49, dueDate: '2026-12-13' },
    });
    const sub = fakeWebhookPayload({
      eventId: 'e2',
      type: 'SUBSCRIPTION_INACTIVATED',
      subscriptionId: 'sub_fake_t',
      tenantId: 't',
      paymentId: 'x',
      valueCents: 0,
      dueDate: '2026-12-13',
    });
    expect(sub).toMatchObject({
      event: 'SUBSCRIPTION_INACTIVATED',
      subscription: { id: 'sub_fake_t' },
    });
    expect(sub).not.toHaveProperty('payment');
  });
});

describe('billing configuration', () => {
  const asaasEnv = {
    BILLING_PROVIDER: 'asaas',
    ASAAS_API_KEY: KEY,
    ASAAS_WEBHOOK_TOKEN: 'wh-token-0123456789abcdef',
  };

  it('defaults to the fake and the sandbox URL', () => {
    expect(loadBillingConfig({})).toEqual({
      provider: 'fake',
      asaasBaseUrl: ASAAS_SANDBOX_URL,
      production: false,
    });
  });

  it('a key alone never selects asaas (like AI_MODE)', () => {
    const c = loadBillingConfig({
      ASAAS_API_KEY: KEY,
      ASAAS_WEBHOOK_TOKEN: 'wh-token-0123456789abcdef',
    });
    expect(c.provider).toBe('fake');
    expect(createPaymentProvider(c).name).toBe('fake');
    expect(loadBillingConfig({ ...asaasEnv, BILLING_PROVIDER: '' }).provider).toBe('fake');
  });

  it('asaas needs a key and a webhook token, and names the missing one', () => {
    expect(() => loadBillingConfig({ BILLING_PROVIDER: 'asaas' })).toThrow(/ASAAS_API_KEY/);
    expect(() => loadBillingConfig({ BILLING_PROVIDER: 'asaas', ASAAS_API_KEY: KEY })).toThrow(
      /ASAAS_WEBHOOK_TOKEN/,
    );
    const c = loadBillingConfig(asaasEnv);
    expect(c).toMatchObject({
      provider: 'asaas',
      asaasApiKey: KEY,
      asaasBaseUrl: ASAAS_SANDBOX_URL,
    });
    expect(createPaymentProvider(c).name).toBe('asaas');
  });

  it('errors never echo the key', () => {
    const attempt = () =>
      loadBillingConfig({ ...asaasEnv, ASAAS_BASE_URL: 'https://api.asaas.com/v3' });
    expect(attempt).toThrow(/ASAAS_BASE_URL/);
    expect(attempt).not.toThrow(new RegExp(KEY));
  });

  it('refuses a non-sandbox base URL unless ASAAS_ALLOW_PRODUCTION=true', () => {
    const live = { ...asaasEnv, ASAAS_BASE_URL: 'https://api.asaas.com/v3' };
    expect(() => loadBillingConfig(live)).toThrow(/ASAAS_ALLOW_PRODUCTION/);
    expect(() => loadBillingConfig({ ...live, ASAAS_ALLOW_PRODUCTION: 'false' })).toThrow(
      /ASAAS_ALLOW_PRODUCTION/,
    );
    expect(loadBillingConfig({ ...live, ASAAS_ALLOW_PRODUCTION: 'true' }).asaasBaseUrl).toBe(
      'https://api.asaas.com/v3',
    );
    // a look-alike host is not the sandbox
    expect(isSandboxUrl('https://api-sandbox.asaas.com.evil.test/v3')).toBe(false);
    expect(isSandboxUrl('https://api-sandbox.asaas.com/v3')).toBe(true);
    expect(() =>
      loadBillingConfig({
        ...asaasEnv,
        ASAAS_BASE_URL: 'https://api-sandbox.asaas.com.evil.test/v3',
      }),
    ).toThrow(/ASAAS_ALLOW_PRODUCTION/);
  });

  it('even with the production flag the URL must be https', () => {
    expect(() =>
      loadBillingConfig({
        ...asaasEnv,
        ASAAS_BASE_URL: 'http://api.asaas.com/v3',
        ASAAS_ALLOW_PRODUCTION: 'true',
      }),
    ).toThrow(/https/);
  });

  it('refuses the fake provider in production', () => {
    expect(() => loadBillingConfig({ NODE_ENV: 'production' })).toThrow(/fake provider is refused/);
    expect(() => loadBillingConfig({ NODE_ENV: 'production', BILLING_PROVIDER: 'fake' })).toThrow(
      /BILLING_PROVIDER/,
    );
    const c = loadBillingConfig({ ...asaasEnv, NODE_ENV: 'production' });
    expect(c).toMatchObject({ provider: 'asaas', production: true });
  });

  it('refuses a development placeholder webhook token in production', () => {
    expect(() =>
      loadBillingConfig({
        ...asaasEnv,
        NODE_ENV: 'production',
        ASAAS_WEBHOOK_TOKEN: 'dev-only-insecure-webhook-token',
      }),
    ).toThrow(/placeholder/);
    // outside production the dev token is fine
    expect(
      loadBillingConfig({
        BILLING_PROVIDER: 'fake',
        ASAAS_WEBHOOK_TOKEN: 'dev-only-insecure-webhook-token',
      }).webhookToken,
    ).toBe('dev-only-insecure-webhook-token');
  });

  it('refuses a placeholder webhook token with asaas in EVERY environment, sandbox included', () => {
    for (const env of [{}, { NODE_ENV: 'development' }, { NODE_ENV: 'test' }]) {
      expect(() =>
        loadBillingConfig({
          ...asaasEnv,
          ...env,
          ASAAS_WEBHOOK_TOKEN: 'dev-only-insecure-asaas-webhook-token',
        }),
      ).toThrow(/placeholder/);
    }
    expect(() =>
      loadBillingConfig({ ...asaasEnv, ASAAS_WEBHOOK_TOKEN: 'my-INSECURE-token-0123456789' }),
    ).toThrow(/placeholder/);
    expect(() =>
      loadBillingConfig({ ...asaasEnv, ASAAS_WEBHOOK_TOKEN: 'a-dev-only-token-0123456789' }),
    ).toThrow(/placeholder/);
  });

  it('a short webhook token is refused', () => {
    expect(() => loadBillingConfig({ ...asaasEnv, ASAAS_WEBHOOK_TOKEN: 'short' })).toThrow(
      /ASAAS_WEBHOOK_TOKEN/,
    );
  });

  it('asaas without a key cannot be built directly either', () => {
    expect(() =>
      createPaymentProvider({
        provider: 'asaas',
        asaasBaseUrl: ASAAS_SANDBOX_URL,
        production: false,
      }),
    ).toThrow(/ASAAS_API_KEY/);
  });
});

describe('what a user sees of a gateway refusal', () => {
  it('caps at 200 characters', () => {
    expect(sanitizeProviderMessage('x'.repeat(500))).toHaveLength(200);
  });

  it('drops long digit runs (CPF, CNPJ, card, also written with separators) and URLs', () => {
    expect(sanitizeProviderMessage('CPF 12345678901 invalido')).not.toMatch(/\d{8}/);
    expect(sanitizeProviderMessage('CPF 123.456.789-01 invalido')).not.toMatch(/789/);
    expect(sanitizeProviderMessage('CNPJ 12.345.678/0001-99 invalido')).not.toMatch(/0001/);
    expect(sanitizeProviderMessage('cartao 4111 1111 1111 1111 recusado')).not.toMatch(/4111/);
    const withUrl = sanitizeProviderMessage('veja https://evil.example/x?a=1 e www.evil.test/y ok');
    expect(withUrl).not.toMatch(/evil/);
    expect(withUrl).toContain('ok');
  });

  it('keeps short numbers and plain sentences', () => {
    expect(sanitizeProviderMessage('O valor minimo e 5 reais')).toBe('O valor minimo e 5 reais');
  });

  it('falls back to a generic sentence when nothing is left', () => {
    expect(sanitizeProviderMessage('https://evil.example')).toMatch(/refused the data/);
    expect(sanitizeProviderMessage(undefined)).toMatch(/refused the data/);
  });

  it('the 422 carries the sanitised text only', () => {
    const e = toHttpError(
      new ProviderError('x', 400, ['CPF 12345678901 invalido https://a.test/b']),
    ) as { getResponse(): { message: string } };
    expect(JSON.stringify(e.getResponse())).not.toMatch(/12345678901|a\.test/);
  });
});

describe('payment URLs', () => {
  it('only https passes', () => {
    expect(httpsUrlOrNull('https://pay.test/i/1')).toBe('https://pay.test/i/1');
    expect(httpsUrlOrNull('http://pay.test/i/1')).toBeNull();
    expect(httpsUrlOrNull('javascript:alert(1)')).toBeNull();
    expect(httpsUrlOrNull('//pay.test/i')).toBeNull();
    expect(httpsUrlOrNull('not a url')).toBeNull();
    expect(httpsUrlOrNull(null)).toBeNull();
  });

  it('the Asaas adapter drops a non-https invoiceUrl', async () => {
    const { provider } = asaas(() => ({ status: 200, body: { invoiceUrl: 'http://x.test/i' } }));
    expect(await provider.getPaymentUrl('pay_1')).toBeNull();
    const ok = asaas(() => ({ status: 200, body: { invoiceUrl: 'https://x.test/i' } }));
    expect(await ok.provider.getPaymentUrl('pay_1')).toBe('https://x.test/i');
  });
});
