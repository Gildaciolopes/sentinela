import { request, type APIRequestContext, type Page } from '@playwright/test';
import { SiteListSchema } from '@sentinela/schemas';
import { env } from './env';

/** Users created by `make seed` (development data only). */
export const SEED_PASSWORD = process.env.SEED_PASSWORD ?? 'sentinela-dev-password';
export const users = {
  freshOwner: 'owner@fresh.example',
  adminCentro: 'admin.centro@fresh.example', // Padaria Centro + Padaria Jardins
  adminFabrica: 'admin.fabrica@fresh.example', // Padaria Fábrica
  polarOwner: 'owner@polar.example',
  platform: 'platform@sentinela.example',
} as const;

/** An API client signed in through the web app's same-origin proxy, as a browser would be. */
export async function signedIn(
  email: string,
  password = SEED_PASSWORD,
): Promise<APIRequestContext> {
  const ctx = await request.newContext({
    baseURL: env.webUrl,
    extraHTTPHeaders: { origin: env.webUrl },
  });
  const res = await ctx.post('/api/auth/sign-in/email', { data: { email, password } });
  if (!res.ok())
    throw new Error(`sign-in failed for ${email}: ${res.status()} ${await res.text()}`);
  return ctx;
}

export async function anonymous(): Promise<APIRequestContext> {
  return request.newContext({ baseURL: env.webUrl, extraHTTPHeaders: { origin: env.webUrl } });
}

/** Site ids by name, as seen by a user who can read them. */
export async function siteIds(ctx: APIRequestContext): Promise<Record<string, string>> {
  const res = await ctx.get('/api/sites');
  const { sites } = SiteListSchema.parse(await res.json());
  return Object.fromEntries(sites.map((s) => [s.name, s.id]));
}

export async function loginInBrowser(page: Page, email: string, password = SEED_PASSWORD) {
  await page.goto('/login');
  await page.getByTestId('login-email').fill(email);
  await page.getByTestId('login-password').fill(password);
  await page.getByTestId('login-submit').click();
  await page.waitForURL(/\/dashboard$/);
}
