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
