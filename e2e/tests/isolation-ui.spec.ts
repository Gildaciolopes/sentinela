import { expect, test } from '@playwright/test';
import { loginInBrowser, signedIn, siteIds, users } from '../support/accounts';

let fresh: Record<string, string>;
let polar: Record<string, string>;

test.beforeAll(async () => {
  const freshOwner = await signedIn(users.freshOwner);
  const polarOwner = await signedIn(users.polarOwner);
  fresh = await siteIds(freshOwner);
  polar = await siteIds(polarOwner);
  await freshOwner.dispose();
  await polarOwner.dispose();
});

test('the dashboard redirects to login without a session', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/login/);
});

test('a wrong password shows an error', async ({ page }) => {
  await page.goto('/login');
  await page.getByTestId('login-email').fill(users.freshOwner);
  await page.getByTestId('login-password').fill('not-the-password');
  await page.getByTestId('login-submit').click();
  await expect(page.getByTestId('login-error')).toBeVisible();
});

test('the owner sees every bakery and can create sites', async ({ page }) => {
  await loginInBrowser(page, users.freshOwner);
  const list = page.getByTestId('site-list');
  for (const name of ['Padaria Centro', 'Padaria Jardins', 'Padaria Fábrica']) {
    await expect(list).toContainText(name);
  }
  await expect(list).not.toContainText('Loja Praia');
  await expect(page.getByTestId('new-site-button')).toBeVisible();
});

test('an admin sees only assigned bakeries and no owner actions', async ({ page }) => {
  await loginInBrowser(page, users.adminCentro);
  const list = page.getByTestId('site-list');
  await expect(list).toContainText('Padaria Centro');
  await expect(list).toContainText('Padaria Jardins');
  await expect(list).not.toContainText('Padaria Fábrica');
  await expect(page.getByTestId('new-site-button')).toHaveCount(0);

  await page.goto(`/dashboard/sites/${fresh['Padaria Centro']}`);
  await expect(page.getByTestId('site-detail')).toContainText('Padaria Centro');
});

test('an admin opening an unassigned bakery gets the forbidden page', async ({ page }) => {
  await loginInBrowser(page, users.adminCentro);
  await page.goto(`/dashboard/sites/${fresh['Padaria Fábrica']}`);
  await expect(page.getByTestId('forbidden-page')).toBeVisible();
  await expect(page.getByTestId('site-detail')).toHaveCount(0);
});

test("another tenant's site is not found, not forbidden", async ({ page }) => {
  await loginInBrowser(page, users.freshOwner);
  await page.goto(`/dashboard/sites/${polar['Loja Praia']}`);
  await expect(page.getByTestId('not-found-page')).toBeVisible();
  await expect(page.getByText('Loja Praia')).toHaveCount(0);
});

test('logout ends the session', async ({ page }) => {
  await loginInBrowser(page, users.adminFabrica);
  await page.getByTestId('logout').click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/login/);
});
