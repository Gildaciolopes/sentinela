import { expect, test } from '@playwright/test';
import { hasTheme, recordThemeChanges, themeTimeline } from '../support/theme';

type Scheme = 'light' | 'dark' | 'no-preference';

const cases: { scheme: Scheme; expected: 'light' | 'dark' }[] = [
  { scheme: 'dark', expected: 'dark' },
  { scheme: 'light', expected: 'light' },
  { scheme: 'no-preference', expected: 'light' },
];

for (const { scheme, expected } of cases) {
  test(`first visit with OS preference "${scheme}" renders ${expected} before first paint`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await recordThemeChanges(page);
    await page.goto('/');

    const { firstPaint, log } = await themeTimeline(page);
    const opposite = expected === 'dark' ? 'light' : 'dark';
    const setAt = log.find((e) => hasTheme(e.cls, expected))?.t;

    expect(setAt, 'theme class was never applied').toBeDefined();
    expect(setAt!).toBeLessThan(firstPaint);
    expect(log.some((e) => hasTheme(e.cls, opposite))).toBe(false);
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${expected}\\b`));
  });
}

test('toggle choice is remembered and overrides the OS preference without a flash', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await expect(page.locator('html')).toHaveClass(/\blight\b/);

  await page.getByTestId('theme-toggle').click();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);

  await recordThemeChanges(page);
  await page.reload();
  const { firstPaint, log } = await themeTimeline(page);
  const setAt = log.find((e) => hasTheme(e.cls, 'dark'))?.t;
  expect(setAt).toBeDefined();
  expect(setAt!).toBeLessThan(firstPaint);
  expect(log.some((e) => hasTheme(e.cls, 'light'))).toBe(false);

  await page.getByTestId('theme-toggle').click();
  await expect(page.locator('html')).toHaveClass(/\blight\b/);
});

test('page renders when browser storage is unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new Error('storage disabled');
      },
    });
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await expect(page.getByTestId('theme-toggle')).toBeVisible();
  expect(errors).toEqual([]);
});

test('reduced motion is respected', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  const durations = await page.evaluate(() =>
    Array.from(document.querySelectorAll('*'))
      .map((el) => getComputedStyle(el))
      .flatMap((s) => [s.transitionDuration, s.animationDuration])
      .flatMap((d) => d.split(',').map((v) => parseFloat(v)))
      .filter((v) => v > 0.01),
  );
  expect(durations).toEqual([]);
});
