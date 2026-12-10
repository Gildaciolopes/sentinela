import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import {
  AlarmWithAckListSchema,
  type AlarmWithAck,
  type ProvisionedDevice,
} from '@sentinela/schemas';
import { loginInBrowser, signedIn, siteIds, users } from '../support/accounts';
import {
  helloFrame,
  provisionAndClaim,
  publishAs,
  telemetryFrame,
  tempAlarmFrame,
} from '../support/devices';

/**
 * Dashboard through the real stack: this suite makes its own devices (provision, claim, frames),
 * so it does not depend on what earlier suites left behind. Owner home by risk, device page with
 * chart and range tabs, alarms page filters and acknowledgement, the owl, axe in both themes,
 * and tenant isolation on the device page.
 */
const suffix = randomUUID().slice(0, 6);
const alarmName = `Câmara dash ${suffix}`;
const calmName = `Balcão dash ${suffix}`;
const bootId = (Date.now() & 0x7fffffff) | 1;

let platform: APIRequestContext;
let freshOwner: APIRequestContext;
let centro = '';
let alarmDevice: ProvisionedDevice;
let alarmId = ''; // database id of the device with the open alarm
let calmId = '';
let openAlarm: AlarmWithAck;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  platform = await signedIn(users.platform);
  freshOwner = await signedIn(users.freshOwner);
  centro = (await siteIds(freshOwner))['Padaria Centro']!;

  const hot = await provisionAndClaim(platform, freshOwner, centro, alarmName);
  const calm = await provisionAndClaim(platform, freshOwner, centro, calmName);
  alarmDevice = hot.device;
  alarmId = hot.id;
  calmId = calm.id;

  // A few readings, then a high-temperature alarm on the first device.
  await publishAs(hot.device, [
    helloFrame(bootId),
    telemetryFrame(1, 1, 420),
    telemetryFrame(2, 2, 430),
    telemetryFrame(3, 3, 912),
    tempAlarmFrame(4, bootId, 1, 1, 912),
  ]);
  await publishAs(calm.device, [
    helloFrame(bootId + 2),
    telemetryFrame(1, 1, 400),
    telemetryFrame(2, 2, 410),
  ]);

  await expect
    .poll(
      async () => {
        const list = AlarmWithAckListSchema.parse(
          await (await freshOwner.get(`/api/alarms?state=open&siteId=${centro}`)).json(),
        );
        openAlarm = list.alarms.find((a) => a.deviceId === alarmId)!;
        return openAlarm?.code;
      },
      { timeout: 30_000 },
    )
    .toBe('TEMP_HIGH');
});

test.afterAll(async () => {
  // Close the alarm so later suites start clean.
  await publishAs(alarmDevice, [tempAlarmFrame(5, bootId, 2, 2, 690)]);
  for (const c of [platform, freshOwner]) await c.dispose();
});

const deviceOrder = (page: Page, siteId: string) =>
  page
    .getByTestId(`overview-site-${siteId}`)
    .locator('li[data-risk]')
    .evaluateAll((els) =>
      els.map((e) => ({
        id: (e.getAttribute('data-testid') ?? '').replace('overview-device-', ''),
        risk: Number(e.getAttribute('data-risk')),
      })),
    );

test('the owner home lists the device with the open alarm first, by risk', async ({ page }) => {
  await loginInBrowser(page, users.freshOwner);
  await expect(page.getByTestId('overview')).toBeVisible();
  const row = page.getByTestId(`overview-device-${alarmId}`);
  await expect(row).toBeVisible({ timeout: 15_000 });
  await expect(row).toHaveAttribute('data-risk', '0');
  await expect(page.getByTestId(`overview-device-${calmId}`)).toBeVisible();

  // Inside the site: risk never goes down the list, and the alarming device leads.
  const order = await deviceOrder(page, centro);
  const risks = order.map((d) => d.risk);
  expect(risks).toEqual([...risks].sort((a, b) => a - b));
  const mine = order.findIndex((d) => d.id === alarmId);
  const calm = order.findIndex((d) => d.id === calmId);
  expect(mine).toBeGreaterThanOrEqual(0);
  expect(order[mine]!.risk).toBe(0);
  expect(mine).toBeLessThan(calm);
  expect(order.slice(0, mine).every((d) => d.risk === 0)).toBe(true);

  // The site with an open alarm is ranked 0 and no calmer site precedes it.
  await expect(page.getByTestId(`overview-site-${centro}`)).toHaveAttribute('data-risk', '0');
  const siteRisks = await page
    .locator('[data-testid^="overview-site-"]')
    .evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-risk'))));
  expect(siteRisks).toEqual([...siteRisks].sort((a, b) => a - b));

  // Big reading and the navigation badge.
  await expect(page.getByTestId(`overview-reading-${alarmId}`)).toHaveAttribute(
    'data-value',
    /^9\.1/,
  );
  await expect(page.getByTestId('nav-alarms-count')).not.toHaveAttribute('data-count', '0');
  // The owl is never next to an open alarm: no all-clear owl while one is open.
  await expect(page.getByTestId('overview-all-clear')).toHaveCount(0);
});

test('the device page draws the chart and switches range', async ({ page }) => {
  await loginInBrowser(page, users.freshOwner);
  await page.goto(`/dashboard/devices/${alarmId}`);
  await expect(page.getByTestId('device-page')).toBeVisible();
  await expect(page.getByTestId('device-name')).toHaveText(alarmName);
  await expect(page.getByTestId('device-id')).toHaveText(alarmDevice.deviceId);
  await expect(page.getByTestId('device-reading')).toHaveAttribute('data-value', /^9\.1/);

  const chart = page.getByTestId('series-chart');
  await expect(chart).toHaveAttribute('data-range', '24h');
  await expect
    .poll(async () => Number(await chart.getAttribute('data-points')), { timeout: 15_000 })
    .toBeGreaterThan(0);
  // A fresh device has a single bucket, drawn as a zero-length cap: check the chart, not its size.
  await expect(chart).toBeVisible();
  expect(await chart.locator('path').count()).toBeGreaterThan(0);
  await expect(page.getByTestId('range-tab-24h')).toHaveAttribute('aria-selected', 'true');

  for (const range of ['6h', '7d', '24h'] as const) {
    await page.getByTestId(`range-tab-${range}`).click();
    await expect(page.getByTestId('series-chart')).toHaveAttribute('data-range', range, {
      timeout: 10_000,
    });
    await expect(page.getByTestId(`range-tab-${range}`)).toHaveAttribute('aria-selected', 'true');
  }

  // The open alarm is drawn as a band and listed in the device's history.
  await expect(page.getByTestId('series-chart').locator('[data-band]').first()).toBeVisible();
  await expect(page.getByTestId('device-alarms')).toBeVisible();
  const row = page.getByTestId(`alarm-row-${openAlarm.id}`);
  await expect(row).toHaveAttribute('data-code', 'TEMP_HIGH');
  await expect(row).toHaveAttribute('data-device-id', alarmId);

  // From the site's device list the name links here.
  await page.goto(`/dashboard/sites/${centro}`);
  await page.getByTestId(`device-link-${alarmId}`).click();
  await expect(page.getByTestId('device-page')).toBeVisible();
});

test('the alarms page filters by code and acknowledges inline', async ({ page }) => {
  await loginInBrowser(page, users.freshOwner);
  await page.getByTestId('nav-alarms').click();
  await expect(page.getByTestId('alarms-page')).toBeVisible();
  await expect(page.getByTestId('alarms-tab-active')).toHaveAttribute('aria-selected', 'true');
  const mine = page.getByTestId(`alarm-row-${openAlarm.id}`);
  await expect(mine).toBeVisible();

  await page.getByTestId('alarms-filter-code').selectOption('DOOR_OPEN');
  await expect(mine).toHaveCount(0);
  await page.getByTestId('alarms-filter-code').selectOption('TEMP_HIGH');
  await expect(mine).toBeVisible();
  const codes = await page
    .locator('[data-testid^="alarm-row-"]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-code')));
  expect(codes.length).toBeGreaterThan(0);
  expect(codes.every((c) => c === 'TEMP_HIGH')).toBe(true);

  await page.getByTestId('alarms-filter-site').selectOption({ label: 'Padaria Centro' });
  await expect(mine).toBeVisible();

  await page.getByTestId(`alarm-ack-button-${openAlarm.id}`).click();
  await page.getByTestId(`alarm-ack-note-${openAlarm.id}`).fill('Visto no painel');
  await page.getByTestId(`alarm-ack-confirm-${openAlarm.id}`).click();
  await expect(page.getByTestId(`alarm-ack-info-${openAlarm.id}`)).toContainText('Visto no painel');

  await page.getByTestId('alarms-tab-history').click();
  await expect(page.getByTestId('alarms-tab-history')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('alarms-tab-active')).toHaveAttribute('aria-selected', 'false');
  // The open alarm is not in the history.
  await expect(mine).toHaveCount(0);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`dashboard, device and alarms pages have no WCAG 2 A/AA violations (${scheme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await loginInBrowser(page, users.freshOwner);
    const pages = [
      { path: '/dashboard', ready: 'overview' },
      { path: `/dashboard/devices/${alarmId}`, ready: 'device-page' },
      { path: '/dashboard/alarms', ready: 'alarms-page' },
    ];
    for (const { path, ready } of pages) {
      await page.goto(path);
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${scheme}\\b`));
      await expect(page.getByTestId(ready)).toBeVisible();
      if (ready === 'device-page') {
        await expect(page.getByTestId('series-chart')).toHaveAttribute('data-range', '24h');
      }
      // Let springs settle so contrast is measured on final colours.
      await page.waitForTimeout(600);
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(
        results.violations.map((v) => `${path} ${v.id}: ${v.help}`),
        `${scheme} ${path}`,
      ).toEqual([]);
    }
  });
}

test('the 404 page shows the surprised owl, also for a device that does not exist', async ({
  page,
}) => {
  await loginInBrowser(page, users.freshOwner);
  await page.goto('/dashboard/devices/does-not-exist');
  await expect(page.getByTestId('not-found-page')).toBeVisible();
  await expect(page.getByTestId('owl')).toHaveAttribute('data-mood', 'surprised');
  await expect(page.getByTestId('owl')).toBeVisible();
});

test("another tenant opening this device's page sees not-found, never its data", async ({
  page,
}) => {
  await loginInBrowser(page, users.polarOwner);
  await page.goto(`/dashboard/devices/${alarmId}`);
  await expect(page.getByTestId('not-found-page')).toBeVisible();
  await expect(page.getByTestId('owl')).toHaveAttribute('data-mood', 'surprised');
  await expect(page.getByTestId('device-page')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(alarmName);
});
