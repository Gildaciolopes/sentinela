import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { SystemStatusSchema } from '@sentinela/schemas';
import { env } from '../support/env';

const composeFile = fileURLToPath(new URL('../../infra/compose.yaml', import.meta.url));
const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', '-f', composeFile, ...args], { stdio: 'inherit' });

test.describe.configure({ mode: 'serial' });

test.afterAll(() => {
  compose('start', 'postgres');
});

test('stopping the database degrades the status within 15 s, then recovers', async ({
  request,
  page,
}) => {
  test.setTimeout(90_000);
  compose('stop', 'postgres');

  await expect
    .poll(
      async () => {
        const res = await request.get(`${env.apiUrl}/health`);
        const status = SystemStatusSchema.parse(await res.json());
        return [res.status(), status.status, status.services[0]?.state];
      },
      { timeout: 15_000, intervals: [500] },
    )
    .toEqual([503, 'degraded', 'down']);

  await page.goto('/');
  await expect(page.getByTestId('service-postgres')).toHaveAttribute('data-state', 'down', {
    timeout: 15_000,
  });

  compose('start', 'postgres');
  await expect
    .poll(async () => (await request.get(`${env.apiUrl}/health`)).status(), {
      timeout: 45_000,
      intervals: [1_000],
    })
    .toBe(200);
});
