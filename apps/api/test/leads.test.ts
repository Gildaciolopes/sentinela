import { CONSENT_VERSION } from '@sentinela/schemas';
import { describe, expect, it, vi } from 'vitest';
import { IS_PUBLIC, REQUIRED_PERMISSION } from '../src/auth/actor.js';
import type { ApiError } from '../src/common/api-error.js';
import { Throttle } from '../src/common/throttle.js';
import type { Config } from '../src/config.js';
import { loadConfig } from '../src/config.js';
import { leadsToCsv, csvCell } from '../src/leads/lead-csv.js';
import { buildLeadConfirmation, buildLeadNotification } from '../src/leads/lead-mail.js';
import { hashIp, userAgentFamily } from '../src/leads/lead-privacy.js';
import { PlatformLeadsController, PublicLeadsController } from '../src/leads/leads.controller.js';
import { LeadsService } from '../src/leads/leads.service.js';
import { LeadsStore } from '../src/leads/leads.store.js';

const config = {
  leadsNotifyEmail: 'owner@sentinela.local',
  leadsIpSalt: 'test-salt-0123456789',
} as Config;

const waitlistBody = {
  name: 'Ana Souza',
  email: 'Ana@Example.com',
  businessType: 'bakery',
  units: 2,
  city: 'Recife',
  locale: 'pt-BR',
  consent: true,
  consentVersion: CONSENT_VERSION,
};
const contactBody = {
  name: 'Bob',
  email: 'bob@example.com',
  message: 'Hello, I have a question.',
  locale: 'en',
  consent: true,
  consentVersion: CONSENT_VERSION,
};
const req = (ip = '203.0.113.9', ua = 'Mozilla/5.0 Chrome/120.0 Safari/537.36') => ({
  headers: { 'x-forwarded-for': ip, 'user-agent': ua },
});

function setup(saveResult = { created: true }) {
  const store = { save: vi.fn(async () => saveResult) };
  const mailer = { sendMessage: vi.fn(async () => undefined) };
  const service = new LeadsService(store as never, mailer as never, new Throttle(), config);
  return { store, mailer, service };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as ApiError).code;
  }
  return 'none';
}

describe('lead validation', () => {
  it('rejects a missing consent, an old consent version and bad fields with 422', async () => {
    const { service, store } = setup();
    const bad = [
      { ...waitlistBody, consent: false },
      { ...waitlistBody, consent: undefined },
      { ...waitlistBody, consentVersion: '2000-01-01' },
      { ...waitlistBody, email: 'nope' },
      { ...waitlistBody, units: 0 },
    ];
    for (const body of bad) expect(await code(service.waitlist(req(), body))).toBe('VALIDATION');
    expect(
      await code(service.contact(req('192.0.2.50'), { ...contactBody, message: 'short' })),
    ).toBe('VALIDATION');
    expect(store.save).not.toHaveBeenCalled();
  });

  it('stores a valid waitlist lead with a lower-cased e-mail', async () => {
    const { service, store } = setup();
    expect(await service.waitlist(req(), waitlistBody)).toEqual({ ok: true });
    expect(store.save).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'WAITLIST', email: 'ana@example.com', units: 2 }),
    );
  });

  it('honeypot: answers ok, stores nothing, sends nothing, counts it', async () => {
    const { service, store, mailer } = setup();
    // The body is otherwise invalid on purpose: a bot must not learn anything from a 422.
    expect(await service.waitlist(req(), { ...waitlistBody, website: 'http://spam' })).toEqual({
      ok: true,
    });
    expect(await service.contact(req(), { website: 'x' })).toEqual({ ok: true });
    expect(store.save).not.toHaveBeenCalled();
    expect(mailer.sendMessage).not.toHaveBeenCalled();
    expect(service.counters.honeypot).toBe(2);
  });

  it('an empty honeypot is a normal submission', async () => {
    const { service, store } = setup();
    await service.contact(req(), { ...contactBody, website: '' });
    expect(store.save).toHaveBeenCalledTimes(1);
  });
});

describe('lead throttle', () => {
  it('allows 5 per minute per IP, then 429; another IP is unaffected', async () => {
    const { service } = setup();
    for (let i = 0; i < 5; i++) await service.contact(req('198.51.100.1'), contactBody);
    expect(await code(service.contact(req('198.51.100.1'), contactBody))).toBe('RATE_LIMITED');
    expect(await code(service.contact(req('198.51.100.2'), contactBody))).toBe('none');
  });

  it('counts honeypot submissions too', async () => {
    const { service } = setup();
    for (let i = 0; i < 5; i++) await service.contact(req('198.51.100.3'), { website: 'x' });
    expect(await code(service.contact(req('198.51.100.3'), { website: 'x' }))).toBe('RATE_LIMITED');
  });
});

describe('no enumeration and upsert', () => {
  it('answers the same body for a new and an already listed address', async () => {
    const fresh = setup({ created: true });
    const repeat = setup({ created: false });
    const a = await fresh.service.waitlist(req(), waitlistBody);
    const b = await repeat.service.waitlist(req(), waitlistBody);
    expect(b).toEqual(a);
    expect(JSON.stringify(b)).toBe('{"ok":true}');
  });

  it('a repeated waitlist address sends no e-mail', async () => {
    const { service, mailer } = setup({ created: false });
    await service.waitlist(req(), waitlistBody);
    expect(mailer.sendMessage).not.toHaveBeenCalled();
  });

  it('store.save updates instead of duplicating a waitlist address', async () => {
    const db = {
      lead: {
        findFirst: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'l1' }),
        create: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    };
    const store = new LeadsStore({ client: db } as never);
    const lead = {
      kind: 'WAITLIST' as const,
      name: 'A B',
      email: 'a@b.test',
      businessType: 'bakery',
      units: 1,
      city: null,
      message: null,
      locale: 'en',
      consentVersion: CONSENT_VERSION,
      ipHash: 'h',
      userAgentFamily: 'chrome',
    };
    expect(await store.save(lead)).toEqual({ created: true });
    expect(await store.save(lead)).toEqual({ created: false });
    expect(db.lead.create).toHaveBeenCalledTimes(1);
    expect(db.lead.updateMany).toHaveBeenCalledTimes(1);
  });

  it('store.save falls back to update when it loses the unique-index race', async () => {
    const db = {
      lead: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async () => {
          throw Object.assign(new Error('dup'), { code: 'P2002' });
        }),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    };
    const store = new LeadsStore({ client: db } as never);
    const result = await store.save({
      kind: 'WAITLIST',
      name: 'A B',
      email: 'a@b.test',
      businessType: null,
      units: null,
      city: null,
      message: null,
      locale: 'en',
      consentVersion: CONSENT_VERSION,
      ipHash: 'h',
      userAgentFamily: 'chrome',
    });
    expect(result).toEqual({ created: false });
  });
});

describe('privacy', () => {
  it('stores a salted hash, never the raw address', async () => {
    const { service, store } = setup();
    await service.waitlist(req('203.0.113.77'), waitlistBody);
    const saved = (store.save.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(saved.ipHash).toBe(hashIp('203.0.113.77', config.leadsIpSalt));
    expect(saved.ipHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(saved)).not.toContain('203.0.113.77');
    expect(hashIp('203.0.113.77', 'other-salt')).not.toBe(saved.ipHash);
  });

  it('keeps only the browser family', () => {
    expect(userAgentFamily('Mozilla/5.0 (X11) Firefox/120.0')).toBe('firefox');
    expect(userAgentFamily('Mozilla/5.0 Chrome/120 Safari/537 Edg/120')).toBe('edge');
    expect(userAgentFamily('Mozilla/5.0 Chrome/120 Safari/537')).toBe('chrome');
    expect(userAgentFamily('Mozilla/5.0 Version/17 Safari/605')).toBe('safari');
    expect(userAgentFamily('curl/8')).toBe('other');
    expect(userAgentFamily(undefined)).toBe('unknown');
  });

  it('production requires a real LEADS_IP_SALT', () => {
    const env = {
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      REDIS_URL: 'redis://localhost:6379',
      MQTT_URL: 'mqtt://localhost:1883',
      MQTT_ADMIN_USERNAME: 'a',
      MQTT_ADMIN_PASSWORD: 'a',
      MQTT_HEALTH_USERNAME: 'h',
      MQTT_HEALTH_PASSWORD: 'h',
      BETTER_AUTH_SECRET: 'prod-secret-0123456789abcdef-0123456789',
      WEB_URL: 'https://app.example',
      SMTP_HOST: 'localhost',
      SMTP_PORT: '1025',
      NODE_ENV: 'production',
    };
    expect(() => loadConfig(env)).toThrow(/LEADS_IP_SALT: required/);
    expect(() => loadConfig({ ...env, LEADS_IP_SALT: 'dev-only-insecure-leads-salt' })).toThrow(
      /placeholder/,
    );
    expect(loadConfig({ ...env, LEADS_IP_SALT: 'a-real-random-salt-value' }).leadsIpSalt).toBe(
      'a-real-random-salt-value',
    );
  });
});

describe('lead e-mails', () => {
  const lead = {
    kind: 'CONTACT' as const,
    name: '<script>alert(1)</script>',
    email: 'x@y.test',
    businessType: null,
    units: null,
    city: null,
    message: 'a <b>bold</b> & "quoted"\nsecond line',
    locale: 'en',
  };

  it('escapes HTML in the notification', () => {
    const { html, text, subject } = buildLeadNotification(lead);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp;');
    expect(html).toContain('&quot;quoted&quot;');
    expect(html).toContain('<br>');
    expect(text).toContain('Message: a <b>bold</b>');
    expect(subject).toContain('contact message');
  });

  it('keeps line breaks of the name out of the subject', () => {
    expect(buildLeadNotification({ ...lead, name: 'A\r\nBcc: x@evil' }).subject).not.toMatch(
      /[\r\n]/,
    );
  });

  it('confirms in the visitor locale', () => {
    const pt = buildLeadConfirmation({ ...lead, kind: 'WAITLIST', locale: 'pt-BR', name: 'Ana' });
    const en = buildLeadConfirmation({ ...lead, kind: 'WAITLIST', locale: 'en', name: 'Ana' });
    expect(pt.subject).toBe('Você está na lista de espera do Sentinela');
    expect(pt.text).toContain('Olá, Ana');
    expect(en.subject).toBe('You are on the Sentinela waitlist');
    expect(en.text).toContain('Hi Ana');
    expect(buildLeadConfirmation({ ...lead, locale: 'pt-BR' }).subject).toBe(
      'Recebemos sua mensagem',
    );
  });

  it('sends the notification to LEADS_NOTIFY_EMAIL and the confirmation to the visitor', async () => {
    const { service, mailer } = setup();
    await service.waitlist(req(), waitlistBody);
    const to = (mailer.sendMessage.mock.calls as unknown as [{ to: string }][]).map((c) => c[0].to);
    expect(to).toEqual(['owner@sentinela.local', 'ana@example.com']);
  });

  it('a mail failure does not fail the request; the lead is stored first and it is counted', async () => {
    const { service, store, mailer } = setup();
    mailer.sendMessage.mockRejectedValue(new Error('smtp down'));
    expect(await service.waitlist(req(), waitlistBody)).toEqual({ ok: true });
    expect(store.save).toHaveBeenCalledTimes(1);
    expect(service.counters.mailFailures).toBe(2);
  });
});

describe('routes and permissions', () => {
  const meta = (target: object, key: string, name: string) =>
    Reflect.getMetadata(name, (target as Record<string, object>)[key] as object) as unknown;

  it('public routes are @Public and POST', () => {
    const proto = PublicLeadsController.prototype;
    expect(meta(proto, 'waitlist', IS_PUBLIC)).toBe(true);
    expect(meta(proto, 'contact', IS_PUBLIC)).toBe(true);
    expect(Reflect.getMetadata('path', PublicLeadsController)).toBe('public');
  });

  it('platform routes need tenant:read and are not public', () => {
    const proto = PlatformLeadsController.prototype;
    for (const key of ['list', 'csv']) {
      expect(meta(proto, key, REQUIRED_PERMISSION)).toBe('tenant:read');
      expect(meta(proto, key, IS_PUBLIC)).toBeUndefined();
    }
  });

  const actor = { userId: 'u1', role: 'PLATFORM', tenantId: null } as never;
  const rows = [
    {
      id: 'l1',
      kind: 'CONTACT' as const,
      name: 'A',
      email: 'a@x.test',
      businessType: null,
      units: null,
      city: null,
      message: 'hi',
      locale: 'en' as const,
      createdAt: '2026-12-10T10:00:00.000Z',
    },
  ];

  it('list validates the query and returns the contract', async () => {
    const store = { list: vi.fn(async () => rows) };
    const controller = new PlatformLeadsController(store as never);
    expect(await controller.list(actor, { kind: 'CONTACT', limit: '5' })).toEqual({ leads: rows });
    expect(store.list).toHaveBeenCalledWith(actor, {
      kind: 'CONTACT',
      limit: 5,
      action: 'lead.list',
    });
    expect(await code(controller.list(actor, { kind: 'OTHER' }))).toBe('VALIDATION');
    expect(await code(controller.list(actor, { limit: '100000' }))).toBe('VALIDATION');
  });

  it('csv is audited as lead.export and returns a CSV body', async () => {
    const store = { list: vi.fn(async () => rows) };
    const controller = new PlatformLeadsController(store as never);
    const csv = await controller.csv(actor, {});
    expect(store.list).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({ action: 'lead.export' }),
    );
    expect(csv.split('\r\n')[0]).toBe(
      'id,kind,name,email,businessType,units,city,message,locale,createdAt',
    );
    expect(Reflect.getMetadata('__headers__', PlatformLeadsController.prototype.csv)).toEqual(
      expect.arrayContaining([
        { name: 'Content-Disposition', value: 'attachment; filename="leads.csv"' },
      ]),
    );
  });

  it('store.list writes the audit row', async () => {
    const db = {
      lead: { findMany: vi.fn(async () => []) },
      auditLog: { create: vi.fn(async () => ({})) },
    };
    const store = new LeadsStore({ client: db } as never);
    await store.list(actor, { limit: 10, action: 'lead.list' });
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'lead.list', entityType: 'Lead', tenantId: null }),
    });
  });
});

describe('CSV escaping', () => {
  it('quotes commas, quotes and newlines', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell(null)).toBe('');
    expect(csvCell(3)).toBe('3');
  });

  it.each(['=1+1', '+SUM(A1)', '-2', '@cmd', '\tTAB'])('neutralises formula %j', (v) => {
    expect(csvCell(v).startsWith("'")).toBe(true);
  });

  it('neutralises a formula that also needs quoting', () => {
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`);
  });

  it('writes a header row and one row per lead', () => {
    const csv = leadsToCsv([
      {
        id: 'l1',
        kind: 'WAITLIST',
        name: '=evil',
        email: 'a@x.test',
        businessType: 'bakery',
        units: 2,
        city: 'Recife, PE',
        message: null,
        locale: 'pt-BR',
        createdAt: '2026-12-10T10:00:00.000Z',
      },
    ]);
    const [header, row] = csv.split('\r\n');
    expect(header).toContain('businessType');
    expect(row).toBe(
      'l1,WAITLIST,\'=evil,a@x.test,bakery,2,"Recife, PE",,pt-BR,2026-12-10T10:00:00.000Z',
    );
  });
});
