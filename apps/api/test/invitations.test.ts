import { HttpException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../src/auth/actor.js';
import type { ApiError } from '../src/common/api-error.js';
import type { Config } from '../src/config.js';
import { canEditIdentity } from '../src/employees/employees.service.js';
import { EmailRegistry } from '../src/invitations/email-registry.js';
import { InvitationAcceptService } from '../src/invitations/invitation-accept.service.js';
import { hashToken } from '../src/invitations/invitation-token.js';
import { InvitationsService } from '../src/invitations/invitations.service.js';
import { PlatformService } from '../src/platform/platform.service.js';
import { onlyLink } from '../src/sites/sites.service.js';

const hashPassword = vi.hoisted(() => vi.fn(async (p: string) => `hash:${p}`));
vi.mock('better-auth/crypto', () => ({ hashPassword }));

const future = new Date(Date.now() + 86_400_000);
const past = new Date(Date.now() - 1000);
const base = {
  id: 'inv1',
  tenantId: 't1',
  email: 'a@x.test',
  role: 'ADMIN',
  siteIds: [],
  acceptedAt: null,
  revokedAt: null,
  expiresAt: future,
  tenant: { status: 'ACTIVE', name: 'Loja' },
};

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as HttpException).getStatus();
  }
};

describe('InvitationAcceptService', () => {
  let db: ReturnType<typeof makeDb>;
  function makeDb(invitation: unknown, userExists = false) {
    const tx = {
      invitation: {
        findUnique: vi.fn(async () => invitation),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      user: { findUnique: vi.fn(async () => (userExists ? { id: 'u' } : null)), create: vi.fn() },
      account: { create: vi.fn() },
      site: { findMany: vi.fn(async () => []) },
      siteAssignment: { createMany: vi.fn() },
      auditLog: { create: vi.fn() },
    };
    return {
      ...tx,
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
      tx,
    };
  }
  const svc = () => new InvitationAcceptService({ client: db } as never);
  const input = { token: 'a'.repeat(43), name: 'N', password: 'correct horse battery' };

  beforeEach(() => hashPassword.mockClear());

  it.each([
    ['unknown', null],
    ['expired', { ...base, expiresAt: past }],
    ['revoked', { ...base, revokedAt: new Date() }],
    ['used', { ...base, acceptedAt: new Date() }],
    ['tenant suspended', { ...base, tenant: { status: 'SUSPENDED', name: 'x' } }],
  ])('a %s token is 404 and never hashes the password', async (_n, row) => {
    db = makeDb(row);
    expect(await status(svc().accept(input))).toBe(404);
    expect(hashPassword).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('looks the token up by its hash', async () => {
    db = makeDb(base);
    await svc().accept(input);
    expect(db.invitation.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tokenHash: hashToken(input.token) } }),
    );
    expect(hashPassword).toHaveBeenCalledOnce();
  });

  it('lookup of an expired or revoked token is 404', async () => {
    db = makeDb({ ...base, expiresAt: past });
    expect(await status(svc().lookup(input.token))).toBe(404);
    db = makeDb({ ...base, revokedAt: new Date() });
    expect(await status(svc().lookup(input.token))).toBe(404);
  });

  it('409 and revokes the invitation when the address got an account meanwhile', async () => {
    db = makeDb(base, true);
    const err = await svc()
      .accept(input)
      .catch((e: unknown) => e);
    expect((err as ApiError).getStatus()).toBe(409);
    expect((err as ApiError).message).toBe('This address cannot be invited');
    expect(db.invitation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { revokedAt: expect.any(Date) } }),
    );
    expect(db.tx.user.create).not.toHaveBeenCalled();
  });
});

describe('InvitationsService', () => {
  const actor = {
    userId: 'u1',
    role: 'OWNER',
    tenantId: 't1',
    siteIds: [],
    tenant: { id: 't1', name: 'Loja', slug: 'loja', status: 'ACTIVE' },
  } as unknown as Actor;
  const config = { webUrl: 'http://web.test' } as Config;

  function build(opts: { taken?: boolean; found?: unknown; mailFails?: boolean } = {}) {
    const tx = {
      invitation: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          ...base,
          ...data,
          id: 'new',
        })),
        findFirst: vi.fn(async () => opts.found ?? null),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          ...base,
          ...data,
        })),
      },
      auditLog: { create: vi.fn() },
    };
    const prisma = {
      client: { ...tx, $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) },
    };
    const emails = { isTaken: vi.fn(async () => opts.taken ?? false) };
    const mailer = {
      sendInvitation: vi.fn(async () => {
        if (opts.mailFails) throw new Error('smtp down');
      }),
    };
    const policy = { assertSitesInScope: vi.fn(async (_a: unknown, ids: string[]) => ids) };
    const svc = new InvitationsService(
      prisma as never,
      policy as never,
      emails as never,
      mailer as never,
      config,
    );
    return { svc, tx, emails, mailer };
  }

  it('answers a generic 409 for a taken address, same text for any reason', async () => {
    const { svc } = build({ taken: true });
    const err = await svc
      .create(actor, { email: 'a@x.test', role: 'OWNER', siteIds: [] })
      .catch((e: unknown) => e);
    expect((err as ApiError).getStatus()).toBe(409);
    expect((err as ApiError).message).toBe('This address cannot be invited');
  });

  it('only counts pending invitations of the own tenant', async () => {
    const { svc, emails } = build();
    await svc.create(actor, { email: 'a@x.test', role: 'OWNER', siteIds: [] });
    expect(emails.isTaken).toHaveBeenCalledWith('a@x.test', 't1');
  });

  it('keeps the invitation pending and answers 502 when SMTP fails', async () => {
    const { svc, tx } = build({ mailFails: true });
    const err = await svc
      .create(actor, { email: 'a@x.test', role: 'OWNER', siteIds: [] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(502);
    expect((err as HttpException).getResponse()).toMatchObject({
      message: 'Invitation saved, e-mail not sent; use resend',
    });
    expect(tx.invitation.update).not.toHaveBeenCalled();
  });

  it('resend rotates token and expiry, audits, and mails the new link', async () => {
    const { svc, tx, mailer } = build({ found: base });
    await svc.resend(actor, 'inv1');
    const data = tx.invitation.update.mock.calls[0]![0].data as { tokenHash: string };
    expect(data.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(tx.auditLog.create).toHaveBeenCalled();
    const link = (mailer.sendInvitation.mock.calls[0] as unknown as [{ link: string }])[0].link;
    const token = new URL(link).searchParams.get('token')!;
    expect(hashToken(token)).toBe(data.tokenHash);
  });

  it.each([
    ['missing or other tenant', null],
    ['accepted', { ...base, acceptedAt: new Date() }],
    ['revoked', { ...base, revokedAt: new Date() }],
    ['expired', { ...base, expiresAt: past }],
  ])('resend of a %s invitation is 404', async (_n, found) => {
    const { svc, mailer } = build({ found });
    expect(await status(svc.resend(actor, 'inv1'))).toBe(404);
    expect(mailer.sendInvitation).not.toHaveBeenCalled();
  });
});

describe('PlatformService.ownerInvitation', () => {
  const actor = { userId: 'p1', role: 'PLATFORM', tenantId: null, siteIds: [] } as unknown as Actor;
  function build(over: { owner?: boolean; previous?: unknown; mailFails?: boolean } = {}) {
    const tx = {
      tenant: { findUnique: vi.fn(async () => ({ id: 't1', name: 'Loja' })) },
      user: {
        findFirst: vi.fn(async () => (over.owner ? { id: 'o' } : null)),
        findUnique: vi.fn(async () => null),
      },
      invitation: {
        findFirst: vi.fn(async () => over.previous ?? null),
        updateMany: vi.fn(async () => ({ count: 1 })),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          ...data,
          id: 'n',
        })),
      },
      auditLog: { create: vi.fn() },
    };
    const system = {
      client: { $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) },
    };
    const mailer = {
      sendInvitation: vi.fn(async () => {
        if (over.mailFails) throw new Error('down');
      }),
    };
    const svc = new PlatformService(
      system as never,
      {} as never,
      mailer as never,
      { webUrl: 'http://web.test' } as Config,
    );
    return { svc, tx, mailer };
  }

  it('409 when the tenant already has an owner', async () => {
    const { svc } = build({ owner: true });
    expect(await status(svc.ownerInvitation(actor, 't1', 'a@x.test'))).toBe(409);
  });

  it('re-sends to the previous owner address, revoking older links', async () => {
    const { svc, tx, mailer } = build({ previous: { email: 'old@x.test' } });
    await svc.ownerInvitation(actor, 't1');
    expect(tx.invitation.updateMany).toHaveBeenCalled();
    expect(tx.invitation.create.mock.calls[0]![0].data).toMatchObject({
      email: 'old@x.test',
      role: 'OWNER',
    });
    expect(tx.auditLog.create).toHaveBeenCalled();
    expect(mailer.sendInvitation).toHaveBeenCalledOnce();
  });

  it('422 without any address to use', async () => {
    const { svc } = build();
    expect(await status(svc.ownerInvitation(actor, 't1'))).toBe(422);
  });

  it('502 on SMTP failure but the invitation is kept', async () => {
    const { svc, tx } = build({ previous: { email: 'old@x.test' }, mailFails: true });
    expect(await status(svc.ownerInvitation(actor, 't1'))).toBe(502);
    expect(tx.invitation.create).toHaveBeenCalled();
  });
});

describe('EmailRegistry', () => {
  it('a pending invitation of another tenant does not block, one of the same tenant does', async () => {
    const findInvitation = vi.fn(async ({ where }: { where: { tenantId: string } }) =>
      where.tenantId === 'mine' ? { id: 'i' } : null,
    );
    const registry = new EmailRegistry({
      client: { user: { findUnique: async () => null }, invitation: { findFirst: findInvitation } },
    } as never);
    expect(await registry.isTaken('a@x.test', 'mine')).toBe(true);
    expect(await registry.isTaken('a@x.test', 'other')).toBe(false);
    expect(await registry.isTaken('a@x.test')).toBe(false);
  });
});

describe('site delete and employee scope rules', () => {
  it('onlyLink flags anyone whose only link is the one being removed', () => {
    expect(onlyLink(['e1', 'e2'], ['e1', 'e2', 'e2'])).toBe(true);
    expect(onlyLink(['e2'], ['e2', 'e2'])).toBe(false);
    expect(onlyLink([], [])).toBe(false);
  });

  it('canEditIdentity: OWNER always, ADMIN only when every link is in scope', () => {
    const admin = { role: 'ADMIN', siteIds: ['a'] } as const;
    expect(canEditIdentity({ role: 'OWNER', siteIds: [] }, [{ siteId: 'z' }])).toBe(true);
    expect(canEditIdentity(admin, [{ siteId: 'a' }])).toBe(true);
    expect(canEditIdentity(admin, [{ siteId: 'a' }, { siteId: 'b' }])).toBe(false);
  });
});
