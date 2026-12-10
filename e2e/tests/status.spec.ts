import { expect, test } from '@playwright/test';

test('status page shows every service up', async ({ page }) => {
  await page.goto('/status');
  await expect(page.getByTestId('status-overall')).toHaveAttribute('data-state', 'ok', {
    timeout: 15_000,
  });
  for (const name of ['postgres', 'redis', 'mqtt']) {
    await expect(page.getByTestId(`service-${name}`)).toHaveAttribute('data-state', 'up');
    await expect(page.getByTestId(`service-${name}`)).toContainText(/\d+\s*ms/);
  }
});
