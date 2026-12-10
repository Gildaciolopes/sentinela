import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const messages = (locale: string) =>
  JSON.parse(
    readFileSync(new URL(`../../apps/web/messages/${locale}.json`, import.meta.url), 'utf8'),
  ) as {
    Site: { tagline: string };
    Status: { title: string };
    Landing: { hero: { title: string } };
  };

const ptBR = messages('pt-BR');
const en = messages('en');

test('pt-BR is the default language', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
  await expect(
    page.getByRole('heading', { level: 1, name: ptBR.Landing.hero.title }),
  ).toBeVisible();
});

test('the status page keeps its translated content', async ({ page }) => {
  await page.goto('/status');
  await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
  await expect(page.getByText(ptBR.Site.tagline)).toBeVisible();
  await expect(page.getByRole('heading', { name: ptBR.Status.title })).toBeVisible();
  await page.goto('/en/status');
  await expect(page.getByText(en.Site.tagline)).toBeVisible();
  await expect(page.getByText(ptBR.Site.tagline)).toHaveCount(0);
});

test('switching to English changes all text and persists across navigation', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('locale-switcher').getByRole('link', { name: 'English' }).click();
  await expect(page).toHaveURL(/\/en$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('heading', { level: 1, name: en.Landing.hero.title })).toBeVisible();
  await expect(page.getByText(ptBR.Landing.hero.title)).toHaveCount(0);

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('a browser asking for an unsupported language gets pt-BR', async ({ browser }) => {
  const context = await browser.newContext({ locale: 'fr-FR' });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page).not.toHaveURL(/\/en/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
  await context.close();
});
