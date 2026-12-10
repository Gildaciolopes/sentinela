import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';
import { AlarmWithAckListSchema, type ProvisionedDevice } from '@sentinela/schemas';
import { extractText, getDocumentProxy } from 'unpdf';
import { anonymous, loginInBrowser, signedIn, siteIds, users } from '../support/accounts';
import {
  helloFrame,
  provisionAndClaim,
  publishAs,
  telemetryFrame,
  tempAlarmFrame,
} from '../support/devices';

/**
 * Temperature report (PDF) through the real stack: this suite makes its own device in Padaria
 * Centro (provision, claim, telemetry, a raise and a clear), downloads the report as the owner
 * through the API and through the UI button, reads the PDF text, and checks the scope rules
 * (other tenant 404, unassigned site 403, range over 31 days 422).
 */
const suffix = randomUUID().slice(0, 6);
const deviceName = `Câmara rel ${suffix}`;
const bootId = (Date.now() & 0x7fffffff) | 1;
const ZONE = 'America/Sao_Paulo';

let platform: APIRequestContext;
let freshOwner: APIRequestContext;
let polarOwner: APIRequestContext;
let adminFabrica: APIRequestContext;
let centro = '';
let device: ProvisionedDevice;
let deviceDbId = '';

/** `YYYY-MM-DD` of today (plus `offsetDays`) at the site's time zone. */
function day(offsetDays: number): string {
  const ms = Date.now() + offsetDays * 86_400_000;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(ms);
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(doc, { mergePages: true });
  // Table cells wrap ("Temperatura alta · Sonda 1" over two lines): compare on flat whitespace.
  return text.replace(/\s+/g, ' ');
}

const reportPath = (query: Record<string, string>) =>
  `/api/reports/temperature.pdf?${new URLSearchParams(query).toString()}`;

async function expectPdf(res: APIResponse): Promise<string> {
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toBe('application/pdf');
  expect(res.headers()['content-disposition']).toMatch(
    /^attachment; filename="sentinela-padaria-centro-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.pdf"$/,
  );
  expect(res.headers()['cache-control']).toContain('no-store');
  const body = await res.body();
  expect(body.subarray(0, 4).toString('latin1')).toBe('%PDF');
  return pdfText(body);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  platform = await signedIn(users.platform);
  freshOwner = await signedIn(users.freshOwner);
  polarOwner = await signedIn(users.polarOwner);
  adminFabrica = await signedIn(users.adminFabrica);
  centro = (await siteIds(freshOwner))['Padaria Centro']!;

  const made = await provisionAndClaim(platform, freshOwner, centro, deviceName);
  device = made.device;
  deviceDbId = made.id;

  // Readings, then a high-temperature alarm that is raised and cleared.
  await publishAs(device, [
    helloFrame(bootId),
    telemetryFrame(1, 1, 420),
    telemetryFrame(2, 2, 430),
    telemetryFrame(3, 3, 912),
    tempAlarmFrame(4, bootId, 1, 1, 912),
    telemetryFrame(5, 4, 440),
    tempAlarmFrame(6, bootId, 2, 2, 690),
  ]);
  await expect
    .poll(
      async () => {
        const list = AlarmWithAckListSchema.parse(
          await (await freshOwner.get(`/api/alarms?siteId=${centro}`)).json(),
        );
        return list.alarms.find((a) => a.deviceId === deviceDbId)?.state;
      },
      { timeout: 30_000 },
    )
    .toBe('CLOSED');
});

test.afterAll(async () => {
  for (const c of [platform, freshOwner, polarOwner, adminFabrica]) await c.dispose();
});

test('the owner downloads the report through the API: PDF headers, site, device and a temperature', async () => {
  const res = await freshOwner.get(reportPath({ siteId: centro, from: day(-2), to: day(1) }));
  const text = await expectPdf(res);
  expect(text).toContain('Padaria Centro');
  expect(text).toContain(deviceName);
  expect(text).toContain('Registro de temperatura'.toUpperCase());
  // Probe 1 read 4,2 / 4,3 / 9,1 / 4,4 today: the minimum and the maximum of the day.
  expect(text).toMatch(/4,2/);
  expect(text).toMatch(/9,1/);
  expect(text).toContain('Temperatura alta');
  expect(text).toContain('Assinatura');
});

test('English report when asked, in the English number format', async () => {
  const res = await freshOwner.get(
    reportPath({ siteId: centro, from: day(-2), to: day(1), locale: 'en' }),
  );
  const text = await expectPdf(res);
  expect(text).toContain('TEMPERATURE LOG');
  expect(text).toContain(deviceName);
  expect(text).toContain('Probe 1');
  expect(text).toMatch(/4\.2/);
  expect(text).toContain('High temperature');
});

test('the owner downloads it with the button on the site page', async ({ page }) => {
  await loginInBrowser(page, users.freshOwner);
  await page.goto(`/dashboard/sites/${centro}`);
  await expect(page.getByTestId('report-panel')).toBeVisible();

  // The default period (7 days) is valid; the button fetches the PDF and saves it from a Blob URL
  // (Playwright reports that as a regular download).
  await expect(page.getByTestId('report-error')).toHaveCount(0);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('report-download').click(),
  ]);
  expect(download.suggestedFilename()).toMatch(
    /^sentinela-padaria-centro-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.pdf$/,
  );
  const path = await download.path();
  const bytes = readFileSync(path);
  expect(bytes.subarray(0, 4).toString('latin1')).toBe('%PDF');
  const text = await pdfText(bytes);
  expect(text).toContain('Padaria Centro');
  expect(text).toContain(deviceName);
  expect(text).toMatch(/\d,\d/);
});

test('presets and the custom period are validated before the download', async ({ page }) => {
  await loginInBrowser(page, users.freshOwner);
  await page.goto(`/dashboard/sites/${centro}`);
  await expect(page.getByTestId('report-panel')).toBeVisible();

  for (const preset of ['30d', 'last-month', '7d']) {
    await page.getByTestId(`report-preset-${preset}`).click();
    await expect(page.getByTestId(`report-preset-${preset}`)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByTestId('report-error')).toHaveCount(0);
  }

  await page.getByTestId('report-preset-custom').click();
  await page.getByTestId('report-from').fill(day(-40));
  await page.getByTestId('report-to').fill(day(0));
  await expect(page.getByTestId('report-error')).toBeVisible();
  await expect(page.getByTestId('report-download')).toHaveAttribute('aria-disabled', 'true');

  await page.getByTestId('report-from').fill(day(0));
  await page.getByTestId('report-to').fill(day(-3));
  await expect(page.getByTestId('report-error')).toBeVisible();

  await page.getByTestId('report-from').fill(day(-3));
  await page.getByTestId('report-to').fill(day(0));
  await expect(page.getByTestId('report-error')).toHaveCount(0);
  await expect(page.getByTestId('report-download')).toBeEnabled();
});

test('scope: an admin outside the site gets 403, another tenant 404, a long range 422, no session 401', async () => {
  const q = { siteId: centro, from: day(-2), to: day(1) };
  expect((await adminFabrica.get(reportPath(q))).status()).toBe(403);
  expect((await polarOwner.get(reportPath(q))).status()).toBe(404);
  expect((await freshOwner.get(reportPath({ ...q, from: day(-40) }))).status()).toBe(422);
  expect((await freshOwner.get(reportPath({ ...q, from: day(2) }))).status()).toBe(422);
  expect((await freshOwner.get(reportPath({ ...q, from: 'ontem' }))).status()).toBe(422);
  expect((await freshOwner.get(reportPath({ ...q, siteId: 'nope' }))).status()).toBe(404);

  const anon = await anonymous();
  expect((await anon.get(reportPath(q))).status()).toBe(401);
  await anon.dispose();
});

test('the other tenant cannot see the panel or the report of this site (UI 404)', async ({
  page,
}) => {
  await loginInBrowser(page, users.polarOwner);
  const res = await page.goto(`/dashboard/sites/${centro}`);
  expect(res?.status()).toBe(404);
  await expect(page.getByTestId('report-panel')).toHaveCount(0);
});
