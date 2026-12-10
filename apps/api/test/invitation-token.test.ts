import { describe, expect, it } from 'vitest';
import {
  generateToken,
  hashToken,
  INVITATION_TTL_MS,
  invitationExpiry,
  invitationLink,
  isPending,
} from '../src/invitations/invitation-token.js';
import { buildInvitationMessage } from '../src/notifications/mailer.service.js';
import { mergeSiteLinks, visibleSiteIds } from '../src/employees/employees.service.js';

describe('invitation tokens', () => {
  it('generates 32 random bytes as base64url', () => {
    const { token } = generateToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(generateToken().token).not.toBe(token);
  });

  it('stores only the SHA-256 hex of the token', () => {
    const { token, tokenHash } = generateToken();
    expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenHash).toBe(hashToken(token));
    expect(tokenHash).not.toContain(token);
    // known vector: sha256("abc")
    expect(hashToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('expires after 7 days', () => {
    const now = new Date('2026-12-10T12:00:00Z');
    expect(INVITATION_TTL_MS).toBe(7 * 24 * 3600 * 1000);
    expect(invitationExpiry(now).toISOString()).toBe('2026-12-17T12:00:00.000Z');
  });

  it('pending means not accepted, not revoked and not expired', () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const base = { acceptedAt: null, revokedAt: null, expiresAt: new Date('2026-12-11T00:00:00Z') };
    expect(isPending(base, now)).toBe(true);
    expect(isPending({ ...base, acceptedAt: now }, now)).toBe(false);
    expect(isPending({ ...base, revokedAt: now }, now)).toBe(false);
    expect(isPending({ ...base, expiresAt: now }, now)).toBe(false);
    expect(isPending({ ...base, expiresAt: new Date('2026-12-10T11:59:59Z') }, now)).toBe(false);
  });

  it('builds the link with the token', () => {
    expect(invitationLink('http://localhost:3000', 'a-b_c')).toBe(
      'http://localhost:3000/invite?token=a-b_c',
    );
  });
});

describe('invitation e-mail', () => {
  it('is pt-BR with an English line and the link', () => {
    const { subject, text } = buildInvitationMessage({
      to: 'x@example.test',
      tenantName: 'Panificadora Fresh',
      role: 'ADMIN',
      link: 'http://localhost:3000/invite?token=abc',
      expiresAt: new Date('2026-12-17T12:00:00Z'),
    });
    expect(subject).toContain('Panificadora Fresh');
    expect(text).toContain('administrador');
    expect(text).toContain('http://localhost:3000/invite?token=abc');
    expect(text).toContain('English:');
    expect(text).toContain('2026-12-17');
  });
});

describe('employee site links', () => {
  const admin = { role: 'ADMIN', siteIds: ['a', 'b'] } as const;
  const owner = { role: 'OWNER', siteIds: [] } as const;

  it('an ADMIN only sees links inside their scope', () => {
    expect(visibleSiteIds(admin, [{ siteId: 'a' }, { siteId: 'z' }])).toEqual(['a']);
    expect(visibleSiteIds(owner, [{ siteId: 'a' }, { siteId: 'z' }])).toEqual(['a', 'z']);
  });

  it('an ADMIN patch keeps links to other sites', () => {
    // employee linked to a and z (outside scope); the admin asks for [b]
    expect(mergeSiteLinks(admin, ['a', 'z'], ['b'])).toEqual({ toAdd: ['b'], toRemove: ['a'] });
    expect(mergeSiteLinks(admin, ['a', 'z'], [])).toEqual({ toAdd: [], toRemove: ['a'] });
  });

  it('an OWNER patch replaces every link', () => {
    expect(mergeSiteLinks(owner, ['a', 'z'], ['b'])).toEqual({
      toAdd: ['b'],
      toRemove: ['a', 'z'],
    });
    expect(mergeSiteLinks(owner, ['a'], ['a'])).toEqual({ toAdd: [], toRemove: [] });
  });
});
