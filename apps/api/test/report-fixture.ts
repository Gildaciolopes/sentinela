import type { ReportLocale } from '@sentinela/schemas';
import { buildTemperatureReport, type BuildInput, type DeviceInput } from '../src/reports/build.js';
import type { ReadingRow } from '../src/reports/reports.sql.js';
import { reportDays } from '../src/reports/time.js';

/**
 * The reference dataset of the temperature report: 3 days at a site in America/Sao_Paulo, two
 * devices (a fridge with two probes, a counter display without limits), an alarm acknowledged
 * through the e-mail link, one never acknowledged, a probe that crosses its limit and a silence.
 * Integer arithmetic only: the readings are the same on every platform.
 */

export const FIXTURE_FROM = '2026-03-01';
export const FIXTURE_TO = '2026-03-03';
export const FIXTURE_ZONE = 'America/Sao_Paulo';
/** Fixed generation time: the only "now" of the reference PDF. */
export const FIXTURE_GENERATED_AT = new Date('2026-03-04T15:30:00.000Z');

const STEP_MS = 5 * 60_000;
const NO_READING = -32768;

/** Local midnight of 2026-03-01 in America/Sao_Paulo (UTC-3, no DST in 2026). */
const START_MS = reportDays(FIXTURE_FROM, FIXTURE_FROM, FIXTURE_ZONE)[0]!.startMs;
const END_MS = reportDays(FIXTURE_TO, FIXTURE_TO, FIXTURE_ZONE)[0]!.endMs;
const hour = (day: number, h: number, m = 0) => START_MS + day * 86_400_000 + (h * 60 + m) * 60_000;

const DEVICES: DeviceInput[] = [
  {
    id: 'dev-camara',
    serial: 'sntl-0001-demo',
    name: 'Câmara fria 1',
    probeCount: 2,
    since: new Date('2026-02-20T12:00:00.000Z'),
    // Before the first applied configuration the alarm thresholds stand in. Then the fridge limit
    // is tight (3.6 °C) until the owner raises it to 8 °C on day 2 at noon; the freezer keeps -15 °C.
    configHistory: [
      {
        appliedAt: new Date(hour(0, 6)),
        probes: [
          { highC: 3.6, lowC: 0 },
          { highC: -15, lowC: null },
        ],
      },
      {
        appliedAt: new Date(hour(1, 12)),
        probes: [
          { highC: 8, lowC: 0 },
          { highC: -15, lowC: null },
        ],
      },
    ],
    highByChannel: new Map([
      [0, 8],
      [1, -15],
    ]),
    lowByChannel: new Map([[0, 0]]),
  },
  {
    id: 'dev-balcao',
    serial: 'sntl-0002-demo',
    name: 'Balcão expositor',
    probeCount: 1,
    since: new Date('2026-02-20T12:00:00.000Z'),
    configHistory: [],
    highByChannel: new Map(),
    lowByChannel: new Map(),
  },
];

function readings(): ReadingRow[] {
  const rows: ReadingRow[] = [];
  let i = 0;
  for (let t = START_MS; t < END_MS; t += STEP_MS, i++) {
    // The counter display goes silent for 1 h 20 min on the night of day 3.
    const silent = t >= hour(2, 2) && t < hour(2, 3, 20);
    // The fridge warms up on day 2 between 13:00 and 14:10.
    const warm = t >= hour(1, 13) && t < hour(1, 14, 10);
    const fridge = warm ? 880 + ((i * 13) % 61) : 350 + ((i * 37) % 41) - 20;
    const freezer = warm ? -1210 + ((i * 7) % 11) : -1800 + ((i * 29) % 61) - 30;
    rows.push({
      deviceId: 'dev-camara',
      epochMs: t,
      temps: [fridge, freezer, NO_READING, NO_READING],
    });
    if (!silent) {
      rows.push({
        deviceId: 'dev-balcao',
        epochMs: t + 60_000,
        temps: [480 + ((i * 17) % 53) - 26, NO_READING, NO_READING, NO_READING],
      });
    }
  }
  return rows;
}

export function fixtureInput(locale: ReportLocale, generatedAt = FIXTURE_GENERATED_AT): BuildInput {
  return {
    generatedAt,
    locale,
    tenantName: 'Padaria Fresh Ltda',
    siteName: 'Padaria Centro',
    timeZone: FIXTURE_ZONE,
    from: FIXTURE_FROM,
    to: FIXTURE_TO,
    devices: DEVICES,
    readings: readings(),
    alarms: [
      {
        deviceId: 'dev-camara',
        deviceName: 'Câmara fria 1',
        code: 'TEMP_HIGH',
        channel: 0,
        openedAt: new Date(hour(1, 13, 15)),
        closedAt: new Date(hour(1, 14, 20)),
        peakValue: 9.4,
        threshold: 8,
        ackedAt: new Date(hour(1, 13, 40)),
        ackedByName: 'Maria Souza',
        ackChannel: 'EMAIL_LINK',
      },
      {
        deviceId: 'dev-balcao',
        deviceName: 'Balcão expositor',
        code: 'DEVICE_SILENT',
        channel: 0,
        openedAt: new Date(hour(2, 2, 20)),
        closedAt: new Date(hour(2, 3, 21)),
        peakValue: null,
        threshold: null,
        ackedAt: null,
        ackedByName: null,
        ackChannel: null,
      },
      {
        deviceId: 'dev-camara',
        deviceName: 'Câmara fria 1',
        code: 'DOOR_OPEN',
        channel: 0,
        openedAt: new Date(hour(2, 9, 5)),
        closedAt: null,
        peakValue: null,
        threshold: null,
        ackedAt: new Date(hour(2, 9, 30)),
        ackedByName: 'Carlos Lima',
        ackChannel: 'DASHBOARD',
      },
    ],
  };
}

export const fixtureReport = (locale: ReportLocale) => buildTemperatureReport(fixtureInput(locale));
