import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type APIRequestContext } from '@playwright/test';
import {
  AlarmListSchema,
  DeviceConfigViewSchema,
  DeviceListSchema,
  OverviewSchema,
  type DeviceConfig,
} from '@sentinela/schemas';
import { loginInBrowser, signedIn, users } from '../support/accounts';
import { otherSimDevice } from '../support/env';

/**
 * Remote threshold configuration through the real stack: PUT the limits as the owner, the worker
 * publishes CONFIG, the simulator (a real device on the broker) applies it and answers, and the
 * device then alarms with the new limit. Isolation and validation on the new routes.
 *
 * Needs `make seed` and the sim image. Runs the seeded sim-normal-01 (Padaria Fábrica, 2 probes)
 * in the normal scenario: probe 1 ramps 2 -> 5 °C, so a 3 °C limit is crossed on the way up.
 */
const composeFile = fileURLToPath(new URL('../../infra/compose.yaml', import.meta.url));
const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
const CONTAINER = 'sentinela-e2e-remote-config';

/** The scenario's own limits: what the device is restored to at the end. */
const SANE: DeviceConfig = {
  probes: [
    { highC: 8, lowC: null, hysteresisC: 1, raiseDelayS: 900, clearDelayS: 60 },
    { highC: -15, lowC: null, hysteresisC: 1, raiseDelayS: 900, clearDelayS: 60 },
  ],
  doorMaxOpenS: 300,
  powerLossDelayS: 30,
  faultDelayS: 120,
  telemetryIntervalS: 60,
};
/** Probe 1 (index 0) alarms above 3.0 °C after 60 s. */
const LOWERED: DeviceConfig = {
  ...SANE,
  probes: [{ ...SANE.probes[0]!, highC: 3, raiseDelayS: 60 }, SANE.probes[1]!],
};

let freshOwner: APIRequestContext;
let polarOwner: APIRequestContext;
let adminCentro: APIRequestContext;
let simulator: ChildProcess | undefined;
let deviceId = '';
let restore = false;
const startedAt = Date.now();

const dockerArgs = (rest: string[]) => [
  'compose',
  ...(existsSync(envFile) ? ['--env-file', envFile] : []),
  '-f',
  composeFile,
  ...rest,
];
const removeContainer = () => spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' });

const getConfig = async (ctx: APIRequestContext = freshOwner) =>
  DeviceConfigViewSchema.parse(await (await ctx.get(`/api/devices/${deviceId}/config`)).json());

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  freshOwner = await signedIn(users.freshOwner);
  polarOwner = await signedIn(users.polarOwner);
  adminCentro = await signedIn(users.adminCentro);
  const list = DeviceListSchema.parse(await (await freshOwner.get('/api/devices')).json());
  const sim = list.devices.find((d) => d.deviceId === otherSimDevice);
  if (!sim) throw new Error(`${otherSimDevice} is not claimed: run make seed`);
  deviceId = sim.id;

  // A leftover container would hold the device's one MQTT connection.
  removeContainer();
  simulator = spawn(
    'docker',
    dockerArgs([
      '--profile',
      'sim',
      'run',
      '--rm',
      '--no-deps',
      '--name',
      CONTAINER,
      'simulator',
      '--scenario',
      '/scenarios/normal.scn',
      '--broker',
      'mqtt://mosquitto:1883',
      '--speed',
      '20',
    ]),
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
});

test.afterAll(async () => {
  simulator?.kill('SIGTERM');
  removeContainer();
  if (restore) {
    // Leave the device on sane limits for the suites that follow.
    await freshOwner.put(`/api/devices/${deviceId}/config`, { data: SANE });
  }
  for (const c of [freshOwner, polarOwner, adminCentro]) await c.dispose();
});

test('the owner sets lower limits and the device confirms them', async () => {
  test.setTimeout(120_000);
  await expect
    .poll(
      async () =>
        (await (await freshOwner.get(`/api/devices/${deviceId}`)).json()).online as boolean,
      { timeout: 60_000 },
    )
    .toBe(true);

  restore = true;
  const put = await freshOwner.put(`/api/devices/${deviceId}/config`, { data: LOWERED });
  expect(put.status()).toBe(200);
  const saved = DeviceConfigViewSchema.parse(await put.json());
  expect(saved.desired.probes[0]).toMatchObject({ highC: 3, raiseDelayS: 60 });
  expect(saved.desired.version).toBeGreaterThan(0);
  expect(['pending', 'applied']).toContain(saved.state);

  await expect
    .poll(async () => (await getConfig()).state, { timeout: 30_000, intervals: [1_000] })
    .toBe('applied');
  const view = await getConfig();
  expect(view.applied?.version).toBe(view.desired.version);
  expect(view.lastResult).toMatchObject({ version: view.desired.version, result: 'applied' });
});

test('the overview and the chart use the configured limit', async () => {
  const overview = OverviewSchema.parse(await (await freshOwner.get('/api/overview')).json());
  const device = overview.sites.flatMap((s) => s.devices).find((d) => d.id === deviceId);
  expect(device?.highLimitC).toBe(3);
  const series = await (await freshOwner.get(`/api/devices/${deviceId}/series?range=6h`)).json();
  expect(series.highLimitC).toBe(3);
});

test('the device alarms with the new limit', async () => {
  test.setTimeout(150_000);
  // The scenario keeps ramping 2 -> 5 °C: above 3 °C for the raise delay opens TEMP_HIGH.
  await expect
    .poll(
      async () => {
        const res = AlarmListSchema.parse(
          await (await freshOwner.get(`/api/alarms?deviceId=${deviceId}&limit=50`)).json(),
        );
        return res.alarms.some(
          (a) =>
            a.code === 'TEMP_HIGH' &&
            a.channel === 0 &&
            a.threshold === 3 &&
            Date.parse(a.openedAt) >= startedAt,
        );
      },
      { timeout: 120_000, intervals: [2_000] },
    )
    .toBe(true);
});

test('scope: an admin of other sites gets 403 and another tenant 404', async () => {
  // sim-normal-01 is in Padaria Fábrica; admin.centro is assigned to Centro and Jardins.
  expect((await adminCentro.put(`/api/devices/${deviceId}/config`, { data: SANE })).status()).toBe(
    403,
  );
  expect((await adminCentro.get(`/api/devices/${deviceId}/config`)).status()).toBe(403);
  expect((await polarOwner.put(`/api/devices/${deviceId}/config`, { data: SANE })).status()).toBe(
    404,
  );
  expect((await polarOwner.get(`/api/devices/${deviceId}/config`)).status()).toBe(404);
  // Rejected requests changed nothing.
  expect((await getConfig()).desired.probes[0]?.highC).toBe(3);
});

test('an invalid configuration is a 422 and changes nothing', async () => {
  const before = (await getConfig()).desired.version;
  // high 1.0 is not above low 0.0 + 2 x hysteresis 1.0.
  const bad = {
    ...SANE,
    probes: [{ highC: 1, lowC: 0, hysteresisC: 1, raiseDelayS: 60, clearDelayS: 60 }],
  };
  expect((await freshOwner.put(`/api/devices/${deviceId}/config`, { data: bad })).status()).toBe(
    422,
  );
  // More probes than the device has.
  const tooMany = { ...SANE, probes: [...SANE.probes, SANE.probes[0], SANE.probes[0]] };
  expect(
    (await freshOwner.put(`/api/devices/${deviceId}/config`, { data: tooMany })).status(),
  ).toBe(422);
  expect(
    (await freshOwner.put(`/api/devices/${deviceId}/config`, { data: { probes: [] } })).status(),
  ).toBe(422);
  expect((await getConfig()).desired.version).toBe(before);
});

test('the device page shows the applied limits state', async ({ page }) => {
  await loginInBrowser(page, users.freshOwner);
  await page.goto(`/dashboard/devices/${deviceId}`);
  await expect(page.getByTestId('config-panel')).toBeVisible();
  await expect(page.getByTestId('config-state')).toHaveAttribute('data-state', 'applied');
  await expect(page.getByTestId('config-form')).toBeVisible();
  await expect(page.getByTestId('config-high-0')).toHaveValue('3');
});
