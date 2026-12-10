import { randomUUID } from 'node:crypto';
import { expect, request, test } from '@playwright/test';
import { MeSchema } from '@sentinela/schemas';
import { anonymous, signedIn, siteIds, users } from '../support/accounts';
import { env } from '../support/env';

interface MailpitSearch {
  messages: { ID: string; To: { Address: string }[] }[];
}

async function inviteLink(email: string): Promise<string> {
  // Plain client: Mailpit rejects API calls that carry a foreign Origin header.
  const ctx = await request.newContext();
  let link = '';
  await expect
    .poll(
      async () => {
        const res = await ctx.get(`${env.mailpitUrl}/api/v1/search`, {
          params: { query: `to:"${email}"` },
        });
        const { messages } = (await res.json()) as MailpitSearch;
        if (!messages[0]) return '';
        const msg = await ctx.get(`${env.mailpitUrl}/api/v1/message/${messages[0].ID}`);
        const { Text } = (await msg.json()) as { Text: string };
        link = Text.match(/https?:\/\/\S+\/invite\?token=[A-Za-z0-9_-]+/)?.[0] ?? '';
        return link;
      },
      { timeout: 15_000 },
    )
    .not.toBe('');
  await ctx.dispose();
  return link;
}

/** Every invitation token e-mailed to an address, once at least `count` messages arrived. */
async function inviteTokens(email: string, count: number): Promise<string[]> {
  const ctx = await request.newContext();
  let tokens: string[] = [];
  await expect
    .poll(
      async () => {
        const res = await ctx.get(`${env.mailpitUrl}/api/v1/search`, {
          params: { query: `to:"${email}"` },
        });
        const { messages } = (await res.json()) as MailpitSearch;
        tokens = [];
        for (const m of messages) {
          const msg = await ctx.get(`${env.mailpitUrl}/api/v1/message/${m.ID}`);
          const { Text } = (await msg.json()) as { Text: string };
          const t = Text.match(/\/invite\?token=([A-Za-z0-9_-]+)/)?.[1];
          if (t) tokens.push(t);
        }
        return tokens.length;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThanOrEqual(count);
  await ctx.dispose();
  return tokens;
}

const fresh = () => `inv-${randomUUID().slice(0, 8)}@example.test`;

test('invitations are listed, revoked and rejected only inside their own tenant', async () => {
  const owner = await signedIn(users.freshOwner);
  const polar = await signedIn(users.polarOwner);
  const anon = await anonymous();
  const sites = await siteIds(owner);
  const polarSites = await siteIds(polar);
  const email = fresh();
  const created = await owner.post('/api/invitations', {
    data: { email, role: 'ADMIN', siteIds: [sites['Padaria Jardins']] },
  });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  try {
    const mine = (await (await owner.get('/api/invitations')).json()) as {
      invitations: { id: string }[];
    };
    const theirs = (await (await polar.get('/api/invitations')).json()) as {
      invitations: { id: string }[];
    };
    expect(mine.invitations.some((i) => i.id === id)).toBe(true);
    expect(theirs.invitations.some((i) => i.id === id)).toBe(false);

    // Another tenant can neither revoke nor re-send it.
    expect((await polar.delete(`/api/invitations/${id}`)).status()).toBe(404);
    expect((await polar.post(`/api/invitations/${id}/resend`)).status()).toBe(404);

    // Sites of another tenant are not found.
    const foreign = await owner.post('/api/invitations', {
      data: { email: fresh(), role: 'ADMIN', siteIds: [polarSites['Loja Praia']] },
    });
    expect(foreign.status()).toBe(404);

    // A pending invitation elsewhere does not block this address; an existing account does,
    // with the same generic message whatever the reason.
    const other = await polar.post('/api/invitations', {
      data: { email, role: 'ADMIN', siteIds: [polarSites['Loja Praia']] },
    });
    expect(other.status()).toBe(201);
    await polar.delete(`/api/invitations/${((await other.json()) as { id: string }).id}`);
    const taken = await owner.post('/api/invitations', {
      data: { email: 'owner@polar.example', role: 'OWNER', siteIds: [] },
    });
    expect(taken.status()).toBe(409);
    expect(((await taken.json()) as { message: string }).message).toBe(
      'This address cannot be invited',
    );
  } finally {
    await owner.delete(`/api/invitations/${id}`);
  }
  const token = (await inviteTokens(email, 1))[0]!;
  expect((await anon.get('/api/invitations/lookup', { params: { token } })).status()).toBe(404);
  expect(
    (
      await anon.post('/api/invitations/accept', {
        data: { token, name: 'Late', password: 'another-long-password' },
      })
    ).status(),
  ).toBe(404);
  for (const ctx of [owner, polar, anon]) await ctx.dispose();
});

test('resend invalidates the old link and works only for pending invitations', async () => {
  const owner = await signedIn(users.freshOwner);
  const anon = await anonymous();
  const sites = await siteIds(owner);
  const email = fresh();
  const created = await owner.post('/api/invitations', {
    data: { email, role: 'ADMIN', siteIds: [sites['Padaria Jardins']] },
  });
  const { id } = (await created.json()) as { id: string };
  try {
    expect((await owner.post(`/api/invitations/${id}/resend`)).status()).toBe(200);
    const tokens = await inviteTokens(email, 2);
    const statuses = await Promise.all(
      tokens.map(async (token) =>
        (await anon.get('/api/invitations/lookup', { params: { token } })).status(),
      ),
    );
    expect(statuses.sort()).toEqual([200, 404]);
  } finally {
    await owner.delete(`/api/invitations/${id}`);
  }
  expect((await owner.post(`/api/invitations/${id}/resend`)).status()).toBe(404);
  for (const ctx of [owner, anon]) await ctx.dispose();
});

test('deactivating a user ends their session; reactivating lets them back in', async () => {
  const owner = await signedIn(users.freshOwner);
  const anon = await anonymous();
  const sites = await siteIds(owner);
  const email = fresh();
  const password = 'convite-senha-segura';
  const created = await owner.post('/api/invitations', {
    data: { email, role: 'ADMIN', siteIds: [sites['Padaria Jardins']] },
  });
  expect(created.status()).toBe(201);
  const token = (await inviteTokens(email, 1))[0]!;
  expect(
    (
      await anon.post('/api/invitations/accept', { data: { token, name: 'Temp Admin', password } })
    ).status(),
  ).toBe(201);
  const { users: list } = (await (await owner.get('/api/users')).json()) as {
    users: { id: string; email: string }[];
  };
  const userId = list.find((u) => u.email === email)!.id;

  const session = await signedIn(email, password);
  try {
    expect((await session.get('/api/me')).status()).toBe(200);
    expect((await owner.patch(`/api/users/${userId}`, { data: { active: false } })).status()).toBe(
      200,
    );
    expect((await session.get('/api/me')).status()).toBe(401);
    await expect(signedIn(email, password)).rejects.toThrow(/sign-in failed/);
    expect((await owner.patch(`/api/users/${userId}`, { data: { active: true } })).status()).toBe(
      200,
    );
    const again = await signedIn(email, password);
    expect((await again.get('/api/me')).status()).toBe(200);
    await again.dispose();
  } finally {
    // Users cannot be deleted; leave the temporary one deactivated.
    await owner.patch(`/api/users/${userId}`, { data: { active: false } });
    for (const ctx of [owner, anon, session]) await ctx.dispose();
  }
});

test('an owner invites an admin who accepts by e-mail and sees only the assigned site', async ({
  page,
}) => {
  const owner = await signedIn(users.freshOwner);
  const sites = await siteIds(owner);
  const email = `admin-${randomUUID().slice(0, 8)}@example.test`;
  const res = await owner.post('/api/invitations', {
    data: { email, role: 'ADMIN', siteIds: [sites['Padaria Jardins']] },
  });
  expect(res.status()).toBe(201);
  // A second pending invitation for the same e-mail is a conflict.
  expect(
    (
      await owner.post('/api/invitations', {
        data: { email, role: 'ADMIN', siteIds: [sites['Padaria Jardins']] },
      })
    ).status(),
  ).toBe(409);

  const link = await inviteLink(email);
  const url = new URL(link);
  const token = url.searchParams.get('token')!;

  await page.goto(`${url.pathname}${url.search}`);
  await page
    .getByTestId('invite-form')
    .getByLabel(/nome|name/i)
    .fill('Admin Convidado');
  const passwords = page.getByTestId('invite-form').locator('input[type="password"]');
  for (const field of await passwords.all()) await field.fill('convite-senha-segura');
  await page.getByTestId('invite-form').locator('button[type="submit"]').click();
  await page.waitForURL(/\/dashboard$/);
  await expect(page.getByTestId('site-list')).toContainText('Padaria Jardins');
  await expect(page.getByTestId('site-list')).not.toContainText('Padaria Centro');

  // The token is single-use.
  const anon = await anonymous();
  expect((await anon.get('/api/invitations/lookup', { params: { token } })).status()).toBe(404);
  expect(
    (
      await anon.post('/api/invitations/accept', {
        data: { token, name: 'Again', password: 'another-long-password' },
      })
    ).status(),
  ).toBe(404);

  const invited = await signedIn(email, 'convite-senha-segura');
  const me = MeSchema.parse(await (await invited.get('/api/me')).json());
  expect(me.user.role).toBe('ADMIN');
  expect(me.siteIds).toEqual([sites['Padaria Jardins']]);
  for (const ctx of [owner, anon, invited]) await ctx.dispose();
});
