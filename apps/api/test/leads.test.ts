import { createHmac } from 'node:crypto';
import {
  ApiErrorSchema,
  ContactRequestSchema as ContactRequestSchemaForTest,
  CONSENT_VERSION,
} from '@sentinela/schemas';
import { describe, expect, it, vi } from 'vitest';
import { IS_PUBLIC, REQUIRED_PERMISSION } from '../src/auth/actor.js';
import type { ApiError } from '../src/common/api-error.js';
import { toErrorBody } from '../src/common/api-exception.filter.js';
import { ipKey } from '../src/common/client-ip.js';
import { parse } from '../src/common/parse.js';
import { Throttle } from '../src/common/throttle.js';
import type { Config } from '../src/config.js';
import { loadConfig } from '../src/config.js';
import { leadsToCsv, csvCell } from '../src/leads/lead-csv.js';
import {
  buildLeadNotification,
  buildWaitlistConfirmation,
  confirmationLink,
} from '../src/leads/lead-mail.js';
import { hashIp, userAgentFamily } from '../src/leads/lead-privacy.js';
import { PlatformLeadsController, PublicLeadsController } from '../src/leads/leads.controller.js';
import { hashToken, LeadsService } from '../src/leads/leads.service.js';
import {
  isPurgeable,
  LeadsStore,
  LEAD_RETENTION_MS,
  retentionWhere,
  UNCONFIRMED_RETENTION_MS,
} from '../src/leads/leads.store.js';

const config = {
  leadsNotifyEmail: 'owner@sentinela.local',
  leadsIpSalt: 'test-salt-0123456789',
  webUrl: 'https://sentinela.test',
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

function setup(saveResult = { created: true }, dayCount = 0) {
  const store = {
    save: vi.fn(async () => saveResult),
    countByIpHashSince: vi.fn(async () => dayCount),
    claimConfirmation: vi.fn(async () => true),
    confirm: vi.fn(async () => true),
  };
  const mailer = {
    sendMessage: vi.fn(
      async (_m: { to: string; subject: string; text: string }): Promise<undefined> => undefined,
    ),
  };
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
    expect(await service.waitlist(req(), { ...waitlistBody, fax_only: 'http://spam' })).toEqual({
      ok: true,
    });
    expect(await service.contact(req(), { fax_only: 'x' })).toEqual({ ok: true });
    expect(store.save).not.toHaveBeenCalled();
    expect(mailer.sendMessage).not.toHaveBeenCalled();
    expect(service.counters.honeypot).toBe(2);
  });

  it('logs the user-agent family of a honeypot hit, never the address', async () => {
    const { service } = setup();
    const warn = vi.spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn');
    await service.contact(req('203.0.113.50', 'Mozilla/5.0 Firefox/120.0'), { fax_only: 'x' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ua=firefox'));
    expect(warn.mock.calls.flat().join(' ')).not.toContain('203.0.113.50');
  });

  it('the old field name `website` is no longer a trap', async () => {
    const { service, store } = setup();
    await service.contact(req(), { ...contactBody, website: 'x' }).catch(() => undefined);
    expect(service.counters.honeypot).toBe(0);
    expect(store.save).toHaveBeenCalledTimes(1);
  });

  it('an empty honeypot is a normal submission', async () => {
    const { service, store } = setup();
    await service.contact(req(), { ...contactBody, fax_only: '' });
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
    for (let i = 0; i < 5; i++) await service.contact(req('198.51.100.3'), { fax_only: 'x' });
    expect(await code(service.contact(req('198.51.100.3'), { fax_only: 'x' }))).toBe(
      'RATE_LIMITED',
    );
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

  it('a repeat for a pending address re-sends the link only when the 24 h claim succeeds', async () => {
    const { service, mailer, store } = setup({ created: false });
    await service.waitlist(req(), waitlistBody);
    await service.flush();
    expect(store.claimConfirmation).toHaveBeenCalledWith('ana@example.com', expect.any(String));
    expect(mailer.sendMessage).toHaveBeenCalledTimes(1); // the confirmation, no owner notification
    expect(mailer.sendMessage.mock.calls[0]?.[0].to).toBe('ana@example.com');

    const limited = setup({ created: false });
    limited.store.claimConfirmation.mockResolvedValue(false);
    await limited.service.waitlist(req(), waitlistBody);
    await limited.service.flush();
    expect(limited.mailer.sendMessage).not.toHaveBeenCalled();
  });

  it('response time does not depend on the mailer or on a new vs repeat address', async () => {
    for (const created of [true, false]) {
      const { service, mailer } = setup({ created });
      mailer.sendMessage.mockImplementation(
        () => new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 300)),
      );
      const t0 = Date.now();
      await service.waitlist(req(), waitlistBody);
      expect(Date.now() - t0).toBeLessThan(150);
      await service.flush();
    }
  });

  it('contact: the owner is notified and the visitor gets nothing', async () => {
    const { service, mailer } = setup();
    await service.contact(req(), contactBody);
    await service.flush();
    expect(mailer.sendMessage.mock.calls.map((c) => c[0].to)).toEqual(['owner@sentinela.local']);
  });

  const stored = {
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

  it('store.save never overwrites an existing waitlist row: a repeat only reports created=false', async () => {
    const db = {
      lead: {
        create: vi
          .fn()
          .mockResolvedValueOnce({})
          .mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' })),
        update: vi.fn(),
        updateMany: vi.fn(),
      },
    };
    const store = new LeadsStore({ client: db } as never);
    expect(await store.save(stored)).toEqual({ created: true });
    expect(await store.save({ ...stored, name: 'Mallory', city: 'Elsewhere' })).toEqual({
      created: false,
    });
    expect(db.lead.update).not.toHaveBeenCalled();
    expect(db.lead.updateMany).not.toHaveBeenCalled();
  });

  it('store.save rethrows other database errors', async () => {
    const db = { lead: { create: vi.fn().mockRejectedValue(new Error('down')) } };
    const store = new LeadsStore({ client: db } as never);
    await expect(store.save(stored)).rejects.toThrow('down');
  });

  it('claimConfirmation is one atomic conditional update (pending, last mail older than 24 h)', async () => {
    const db = { lead: { updateMany: vi.fn(async () => ({ count: 1 })) } };
    const store = new LeadsStore({ client: db } as never);
    const now = new Date('2026-12-10T12:00:00Z');
    expect(await store.claimConfirmation('a@b.test', 'hash', now)).toBe(true);
    const arg = (db.lead.updateMany.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(arg).toMatchObject({
      where: {
        kind: 'WAITLIST',
        email: 'a@b.test',
        confirmedAt: null,
        OR: [
          { lastConfirmationSentAt: null },
          { lastConfirmationSentAt: { lt: new Date('2026-12-09T12:00:00Z') } },
        ],
      },
      data: { confirmationTokenHash: 'hash', lastConfirmationSentAt: now },
    });
    db.lead.updateMany.mockResolvedValue({ count: 0 });
    expect(await store.claimConfirmation('a@b.test', 'hash', now)).toBe(false);
  });
});

describe('double opt-in', () => {
  it('stores a new waitlist lead as pending with the SHA-256 of a 32-byte token', async () => {
    const { service, store, mailer } = setup();
    await service.waitlist(req(), waitlistBody);
    await service.flush();
    const saved = (store.save.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(saved.confirmationTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.lastConfirmationSentAt).toBeInstanceOf(Date);
    const expires = (saved.confirmationExpiresAt as Date).getTime() - Date.now();
    expect(Math.abs(expires - 7 * 86_400_000)).toBeLessThan(5_000);
    expect(saved).not.toHaveProperty('confirmedAt');
    const confirmation = mailer.sendMessage.mock.calls[1]?.[0];
    const link = confirmation?.text.match(/https:\S+/)?.[0] ?? '';
    const token = new URL(link).searchParams.get('token') ?? '';
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(hashToken(token)).toBe(saved.confirmationTokenHash);
  });

  it('a contact message is stored without any confirmation fields', async () => {
    const { service, store } = setup();
    await service.contact(req(), contactBody);
    const saved = (store.save.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(saved).not.toHaveProperty('confirmationTokenHash');
  });

  it('the link is locale specific and uses WEB_URL', () => {
    expect(confirmationLink('https://s.test', 'pt-BR', 'abc')).toBe(
      'https://s.test/lista-de-espera/confirmar?token=abc',
    );
    expect(confirmationLink('https://s.test', 'en', 'abc')).toBe(
      'https://s.test/en/waitlist/confirm?token=abc',
    );
  });

  it('confirm: POST only, hashes the token, 404 when unknown or expired', async () => {
    const { service, store } = setup();
    expect(await service.confirm(req(), { token: 'x'.repeat(43) })).toEqual({ ok: true });
    expect(store.confirm).toHaveBeenCalledWith(hashToken('x'.repeat(43)));
    store.confirm.mockResolvedValue(false);
    expect(await code(service.confirm(req(), { token: 'y'.repeat(43) }))).toBe('NOT_FOUND');
    expect(await code(service.confirm(req(), { token: 'short' }))).toBe('VALIDATION');
    expect(Reflect.getMetadata('method', PublicLeadsController.prototype.confirm)).toBe(1); // POST
    expect(Reflect.getMetadata('path', PublicLeadsController.prototype.confirm)).toBe(
      'waitlist/confirm',
    );
    expect(Reflect.getMetadata(IS_PUBLIC, PublicLeadsController.prototype.confirm)).toBe(true);
  });

  it('store.confirm: confirms a live token once, refuses an expired or unknown one', async () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const row = (over: object) => ({
      id: 'l1',
      confirmedAt: null,
      confirmationExpiresAt: new Date('2026-12-12T00:00:00Z'),
      ...over,
    });
    const db = {
      lead: { findUnique: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
    };
    const store = new LeadsStore({ client: db } as never);
    db.lead.findUnique.mockResolvedValueOnce(null);
    expect(await store.confirm('h', now)).toBe(false);
    db.lead.findUnique.mockResolvedValueOnce(
      row({ confirmationExpiresAt: new Date('2026-12-10T11:00:00Z') }),
    );
    expect(await store.confirm('h', now)).toBe(false);
    expect(db.lead.updateMany).not.toHaveBeenCalled();
    db.lead.findUnique.mockResolvedValueOnce(row({}));
    expect(await store.confirm('h', now)).toBe(true);
    expect(db.lead.updateMany).toHaveBeenCalledWith({
      where: { id: 'l1', confirmedAt: null },
      data: { confirmedAt: now },
    });
    db.lead.findUnique.mockResolvedValueOnce(row({ confirmedAt: now }));
    expect(await store.confirm('h', now)).toBe(true); // double click
    expect(db.lead.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe('confirmation e-mail content', () => {
  const hostile = {
    ...waitlistBody,
    name: 'Visit http://evil.example NOW <b>win</b>',
    city: 'Send money to evil@evil.example',
  };

  it('contains fixed wording and the link only: no name, city or other free text', async () => {
    const { service, mailer } = setup();
    await service.waitlist(req(), hostile);
    await service.flush();
    const confirmation = mailer.sendMessage.mock.calls
      .map((c) => c[0])
      .find((m) => m.to === 'ana@example.com');
    expect(confirmation).toBeDefined();
    const all = `${confirmation?.subject}\n${confirmation?.text}`;
    for (const typed of ['evil', 'win', 'NOW', 'Visit', 'money', 'Recife', 'Ana', 'Souza']) {
      expect(all).not.toContain(typed);
    }
    expect(confirmation?.text).toContain('https://sentinela.test/lista-de-espera/confirmar?token=');
  });

  it('is built from the locale and the link alone', () => {
    const pt = buildWaitlistConfirmation('pt-BR', 'https://s.test/l?token=t');
    const en = buildWaitlistConfirmation('en', 'https://s.test/l?token=t');
    expect(pt.subject).toBe('Confirme sua vaga na lista de espera do Sentinela');
    expect(en.subject).toBe('Confirm your place on the Sentinela waitlist');
    expect(pt.text).toContain('https://s.test/l?token=t');
    expect(buildWaitlistConfirmation.length).toBe(2);
  });
});

describe('IPv6 and the daily cap', () => {
  it('keys IPv6 by /64 and IPv4 as is', () => {
    expect(ipKey('203.0.113.9')).toBe('203.0.113.9');
    expect(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:0DB8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:db8:1:2:ffff::')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipKey('::1')).toBe('0:0:0:0::/64');
    expect(ipKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
  });

  it('the per-minute limit holds across addresses of one /64', async () => {
    const { service } = setup();
    for (let i = 0; i < 5; i++) {
      await service.contact(req(`2001:db8:1:2::${i + 1}`), contactBody);
    }
    expect(await code(service.contact(req('2001:db8:1:2:9::9'), contactBody))).toBe('RATE_LIMITED');
    expect(await code(service.contact(req('2001:db8:1:3::1'), contactBody))).toBe('none');
  });

  it('a persistent cap of 30 per pseudonymised address per 24 h comes from the Lead rows', async () => {
    const { service, store } = setup({ created: true }, 30);
    expect(await code(service.contact(req('198.51.100.20'), contactBody))).toBe('RATE_LIMITED');
    expect(store.save).not.toHaveBeenCalled();
    const [hash, since] = store.countByIpHashSince.mock.calls[0] as unknown as [string, Date];
    expect(hash).toBe(hashIp('198.51.100.20', config.leadsIpSalt));
    expect(Date.now() - since.getTime()).toBeGreaterThan(86_399_000);
    const ok = setup({ created: true }, 29);
    expect(await code(ok.service.contact(req('198.51.100.21'), contactBody))).toBe('none');
  });
});

describe('throttle eviction', () => {
  const hit = (t: Throttle, key: string, now = 1_000): 'ok' | 'limited' => {
    try {
      t.hit(key, 2, 60_000, now);
      return 'ok';
    } catch {
      return 'limited';
    }
  };

  it('evicts the oldest buckets one by one instead of clearing everything', () => {
    const t = new Throttle();
    t.maxBuckets = 5;
    hit(t, 'old');
    hit(t, 'old');
    expect(hit(t, 'old')).toBe('limited');
    for (const k of ['a', 'b', 'c']) hit(t, k);
    hit(t, 'recent');
    hit(t, 'recent');
    expect(hit(t, 'recent')).toBe('limited');
    hit(t, 'new'); // sixth bucket: only the oldest goes
    const size = (t as unknown as { buckets: Map<string, unknown> }).buckets.size;
    expect(size).toBe(5);
    expect(hit(t, 'recent')).toBe('limited'); // not wiped
    expect(hit(t, 'old')).toBe('ok'); // evicted, starts over
  });

  it('prunes expired buckets before evicting live ones', () => {
    const t = new Throttle();
    t.maxBuckets = 3;
    hit(t, 'live', 1_000);
    hit(t, 'live', 1_000);
    expect(hit(t, 'live', 1_000)).toBe('limited');
    hit(t, 'x', 0); // expires at 60_000
    hit(t, 'y', 0);
    hit(t, 'z', 70_000); // 'x' and 'y' expired, so 'live' (resetAt 61_000) is expired too
    expect((t as unknown as { buckets: Map<string, unknown> }).buckets.size).toBe(1);
  });
});

describe('privacy', () => {
  it('stores a keyed HMAC of the address, never the raw address', async () => {
    const { service, store } = setup();
    await service.waitlist(req('203.0.113.77'), waitlistBody);
    const saved = (store.save.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(saved.ipHash).toBe(hashIp('203.0.113.77', config.leadsIpSalt));
    expect(saved.ipHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(saved)).not.toContain('203.0.113.77');
    expect(hashIp('203.0.113.77', 'other-secret-value')).not.toBe(saved.ipHash);
    expect(saved.ipHash).toBe(
      createHmac('sha256', config.leadsIpSalt).update('203.0.113.77').digest('hex'),
    );
  });

  it('hashes the /64 of an IPv6 address, so one subscriber is one pseudonym', () => {
    expect(hashIp('2001:db8:1:2::1', 'secret-value-0123')).toBe(
      hashIp('2001:db8:1:2:ffff:eeee:dddd:cccc', 'secret-value-0123'),
    );
    expect(hashIp('2001:db8:1:3::1', 'secret-value-0123')).not.toBe(
      hashIp('2001:db8:1:2::1', 'secret-value-0123'),
    );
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
      BILLING_PROVIDER: 'asaas',
      ASAAS_API_KEY: 'test-key-not-real',
      ASAAS_WEBHOOK_TOKEN: 'wh-token-0123456789abcdef',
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

  it('sends the notification to LEADS_NOTIFY_EMAIL and the confirmation link to the visitor', async () => {
    const { service, mailer } = setup();
    await service.waitlist(req(), waitlistBody);
    await service.flush();
    const to = mailer.sendMessage.mock.calls.map((c) => c[0].to);
    expect(to).toEqual(['owner@sentinela.local', 'ana@example.com']);
  });

  it('a mail failure does not fail the request; the lead is stored first and it is counted', async () => {
    const { service, store, mailer } = setup();
    mailer.sendMessage.mockRejectedValue(new Error('smtp down'));
    expect(await service.waitlist(req(), waitlistBody)).toEqual({ ok: true });
    await service.flush();
    expect(store.save).toHaveBeenCalledTimes(1);
    expect(service.counters.mailFailures).toBe(2);
  });
});

describe('retention and privacy deletion', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const DAY = 86_400_000;

  it('selects leads older than 24 months and unconfirmed waitlist entries older than 30 days', () => {
    const cases: [string, Parameters<typeof isPurgeable>[0], boolean][] = [
      [
        'fresh pending waitlist',
        { kind: 'WAITLIST', createdAt: ago(5 * DAY), confirmedAt: null },
        false,
      ],
      [
        'pending waitlist 31 days',
        { kind: 'WAITLIST', createdAt: ago(31 * DAY), confirmedAt: null },
        true,
      ],
      [
        'pending waitlist 29 days',
        { kind: 'WAITLIST', createdAt: ago(29 * DAY), confirmedAt: null },
        false,
      ],
      [
        'confirmed waitlist 31 days',
        { kind: 'WAITLIST', createdAt: ago(31 * DAY), confirmedAt: ago(30 * DAY) },
        false,
      ],
      [
        'confirmed waitlist 25 months',
        {
          kind: 'WAITLIST',
          createdAt: ago(LEAD_RETENTION_MS + DAY),
          confirmedAt: ago(LEAD_RETENTION_MS),
        },
        true,
      ],
      ['contact 31 days', { kind: 'CONTACT', createdAt: ago(31 * DAY), confirmedAt: null }, false],
      [
        'contact 25 months',
        { kind: 'CONTACT', createdAt: ago(LEAD_RETENTION_MS + DAY), confirmedAt: null },
        true,
      ],
    ];
    for (const [name, lead, expected] of cases) expect(isPurgeable(lead, now), name).toBe(expected);
  });

  it('the where clause encodes the same two cut-offs', () => {
    expect(retentionWhere(now)).toEqual({
      OR: [
        { createdAt: { lt: ago(LEAD_RETENTION_MS) } },
        { kind: 'WAITLIST', confirmedAt: null, createdAt: { lt: ago(UNCONFIRMED_RETENTION_MS) } },
      ],
    });
    expect(LEAD_RETENTION_MS).toBe(730 * DAY);
    expect(UNCONFIRMED_RETENTION_MS).toBe(30 * DAY);
  });

  it('purgeExpired deletes by that clause and audits only the count', async () => {
    const db = {
      lead: { deleteMany: vi.fn(async () => ({ count: 3 })) },
      auditLog: { create: vi.fn(async () => ({})) },
    };
    const store = new LeadsStore({ client: db } as never);
    expect(await store.purgeExpired(now)).toBe(3);
    expect(db.lead.deleteMany).toHaveBeenCalledWith({ where: retentionWhere(now) });
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'lead.retention', data: { count: 3 } }),
    });
    db.lead.deleteMany.mockResolvedValue({ count: 0 });
    db.auditLog.create.mockClear();
    expect(await store.purgeExpired(now)).toBe(0);
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  const actor = { userId: 'u1', role: 'PLATFORM', tenantId: null } as never;

  it('DELETE /platform/leads?email= needs tenant:manage and deletes every lead of the address', async () => {
    const proto = PlatformLeadsController.prototype;
    expect(Reflect.getMetadata(REQUIRED_PERMISSION, proto.remove)).toBe('tenant:manage');
    expect(Reflect.getMetadata(IS_PUBLIC, proto.remove)).toBeUndefined();
    expect(Reflect.getMetadata('method', proto.remove)).toBe(3); // DELETE
    expect(Reflect.getMetadata('path', proto.remove)).toBe('leads');
    const store = { deleteByEmail: vi.fn(async () => 2) };
    const controller = new PlatformLeadsController(store as never);
    expect(await controller.remove(actor, { email: 'Ana@Example.com' })).toEqual({ deleted: 2 });
    expect(store.deleteByEmail).toHaveBeenCalledWith(actor, 'ana@example.com');
    expect(await code(controller.remove(actor, {}))).toBe('VALIDATION');
    expect(await code(controller.remove(actor, { email: 'nope' }))).toBe('VALIDATION');
  });

  it('store.deleteByEmail removes all kinds and audits lead.delete without the address', async () => {
    const db = {
      lead: { deleteMany: vi.fn(async () => ({ count: 2 })) },
      auditLog: { create: vi.fn(async () => ({})) },
    };
    const store = new LeadsStore({ client: db } as never);
    expect(await store.deleteByEmail(actor, 'ana@example.com')).toBe(2);
    expect(db.lead.deleteMany).toHaveBeenCalledWith({ where: { email: 'ana@example.com' } });
    const audit = JSON.stringify(db.auditLog.create.mock.calls[0]);
    expect(audit).toContain('lead.delete');
    expect(audit).not.toContain('ana@example.com');
  });
});

describe('422 body', () => {
  it('carries issues with dotted paths and no submitted values; ApiErrorSchema accepts it', () => {
    let error: unknown;
    try {
      parse(ContactRequestSchemaForTest, { ...contactBody, message: 'secret-sh' });
    } catch (e) {
      error = e;
    }
    const body = toErrorBody(error, () => undefined);
    expect(body.code).toBe('VALIDATION');
    expect(body.message).toContain('message');
    expect(body.issues?.[0]?.path).toBe('message');
    expect(JSON.stringify(body)).not.toContain('secret-sh');
    expect(ApiErrorSchema.parse(body).issues?.[0]?.path).toBe('message');
  });

  it('non-validation errors have no issues key', () => {
    const body = toErrorBody(new Error('boom'), () => undefined);
    expect(body).not.toHaveProperty('issues');
    expect(ApiErrorSchema.safeParse(body).success).toBe(false); // INTERNAL is not a public code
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
      confirmedAt: null,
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
      'id,kind,name,email,businessType,units,city,message,locale,confirmedAt,createdAt',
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
        confirmedAt: null,
        createdAt: '2026-12-10T10:00:00.000Z',
      },
    ]);
    const [header, row] = csv.split('\r\n');
    expect(header).toContain('businessType');
    expect(row).toBe(
      'l1,WAITLIST,\'=evil,a@x.test,bakery,2,"Recife, PE",,pt-BR,,2026-12-10T10:00:00.000Z',
    );
  });
});
