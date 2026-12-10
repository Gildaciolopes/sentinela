import { createHash, randomBytes } from 'node:crypto';

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** SHA-256 of the token, hex. Only this is stored; the token itself exists in the e-mail alone. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** 32 random bytes as base64url (43 characters) and the hash to store. */
export function generateToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashToken(token) };
}

export function invitationExpiry(now: Date = new Date()): Date {
  return new Date(now.getTime() + INVITATION_TTL_MS);
}

export interface InvitationState {
  acceptedAt: Date | null;
  revokedAt: Date | null;
  expiresAt: Date;
}

/** Pending = not accepted, not revoked, not expired. Single-use and expiry hang on this. */
export function isPending(invitation: InvitationState, now: Date = new Date()): boolean {
  return (
    invitation.acceptedAt === null &&
    invitation.revokedAt === null &&
    invitation.expiresAt.getTime() > now.getTime()
  );
}

export function invitationLink(webUrl: string, token: string): string {
  return `${webUrl}/invite?token=${encodeURIComponent(token)}`;
}
