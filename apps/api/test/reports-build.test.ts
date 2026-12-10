import { describe, expect, it } from 'vitest';
import { buildTemperatureReport, type BuildInput, type DeviceInput } from '../src/reports/build.js';
import { reportDays } from '../src/reports/time.js';

const MIN = 60_000;
const ZONE = 'America/Sao_Paulo';
const days = reportDays('2026-03-01', '2026-03-02', ZONE);
const start = days[0]!.startMs;
const end = days[1]!.endMs;
const at = (m: number) => start + m * MIN;

const device = (over: Partial<DeviceInput> = {}): DeviceInput => ({
  id: 'd1',
  serial: 'sntl-1',
  name: 'Câmara',
  probeCount: 1,
  since: new Date(start - 30 * 86_400_000),
  configHistory: [],
  highByChannel: new Map(),
  lowByChannel: new Map(),
  ...over,
});

/** A reading every 5 minutes from `fromMin` to `toMin` at `c` centi-degrees. */
const series = (fromMin: number, toMin: number, c: number) => {
  const rows = [];
  for (let m = fromMin; m < toMin; m += 5) {
    rows.push({ deviceId: 'd1', epochMs: at(m), temps: [c, -32768, -32768, -32768] });
  }
  return rows;
};

const build = (devices: DeviceInput[], readings: BuildInput['readings']) =>
  buildTemperatureReport({
    generatedAt: new Date(end + 86_400_000),
    locale: 'pt-BR',
    tenantName: 'T',
    siteName: 'S',
    timeZone: ZONE,
    from: '2026-03-01',
    to: '2026-03-02',
    devices,
    readings,
    alarms: [],
  });

const cfg = (appliedMin: number, highC: number, lowC: number | null = null) => ({
  appliedAt: new Date(at(appliedMin)),
  probes: [{ highC, lowC }],
});

describe('limits in force over the period', () => {
  it('a mid-period change counts the minutes against the right limit on each side', () => {
    // 8 C for two days. Limit 5 C until 12:00 of day 1, 12 C after: only the morning counts.
    const report = build(
      [device({ configHistory: [cfg(-600, 5), cfg(12 * 60, 12)] })],
      series(-15, 2880 + 15, 800),
    );
    const probe = report.devices[0]!.probes[0]!;
    expect(probe.rows[0]!.minutesOutside).toBe(12 * 60);
    expect(probe.rows[1]!.minutesOutside).toBe(0);
    expect(probe.segments.map((g) => [g.fromMs, g.toMs, g.limits.highC])).toEqual([
      [start, at(12 * 60), 5],
      [at(12 * 60), end, 12],
    ]);
    expect(probe.limits.highC).toBe(12); // the limits at the end of the period
  });

  it('the reverse: limits lowered mid-period', () => {
    const report = build(
      [device({ configHistory: [cfg(-600, 12), cfg(12 * 60, 5)] })],
      series(-15, 2880 + 15, 800),
    );
    const probe = report.devices[0]!.probes[0]!;
    expect(probe.rows[0]!.minutesOutside).toBe(12 * 60);
    expect(probe.rows[1]!.minutesOutside).toBe(1440);
  });

  it('before the first applied configuration the alarm thresholds stand in; none = not configured', () => {
    const withAlarm = build(
      [device({ configHistory: [cfg(12 * 60, 12)], highByChannel: new Map([[0, 5]]) })],
      series(-15, 2880 + 15, 800),
    );
    const p = withAlarm.devices[0]!.probes[0]!;
    expect(p.segments.map((g) => [g.source, g.limits.highC])).toEqual([
      ['alarm', 5],
      ['config', 12],
    ]);
    expect(p.rows[0]!.minutesOutside).toBe(12 * 60);

    const none = build([device()], series(-15, 2880 + 15, 800)).devices[0]!.probes[0]!;
    expect(none.measured).toBe(false);
    expect(none.segments).toHaveLength(1);
    expect(none.segments[0]!.source).toBe('none');
    expect(none.rows[0]!.minutesOutside).toBeNull();
  });

  it('a configuration with the same limits is not a change; one before the period is not listed', () => {
    const same = build([device({ configHistory: [cfg(-600, 8), cfg(300, 8)] })], series(0, 60, 400))
      .devices[0]!.probes[0]!;
    expect(same.segments).toHaveLength(1);
    const old = build(
      [device({ configHistory: [cfg(-3000, 5), cfg(-600, 8)] })],
      series(0, 60, 400),
    ).devices[0]!.probes[0]!;
    expect(old.segments).toHaveLength(1);
    expect(old.segments[0]!.limits.highC).toBe(8);
  });

  it('a probe the configuration does not cover has no limits', () => {
    const report = build(
      [device({ probeCount: 2, configHistory: [cfg(-600, 5)] })],
      series(0, 60, 800),
    );
    expect(report.devices[0]!.probes[0]!.measured).toBe(true);
    expect(report.devices[0]!.probes[1]!.measured).toBe(false);
  });

  it('the marked figures follow the limits at the time of the reading', () => {
    const report = build(
      [device({ configHistory: [cfg(-600, 5), cfg(12 * 60, 12)] })],
      series(-15, 2880 + 15, 800),
    );
    const [d1, d2] = report.devices[0]!.probes[0]!.rows;
    expect(d1!.outside.max).toBe(true); // 8 C was outside while the limit was 5 C
    expect(d2!.outside.max).toBe(false); // and inside once it is 12 C
  });
});

describe('silences around the period', () => {
  it('a silence that straddles the start or the end is reported inside the period only', () => {
    const rows = [
      ...series(-10, -5, 400), // last reading 10 min before the start...
      ...series(15, 2860, 400), // ...next one 15 min after: 25 min of silence
      ...series(2885, 2895, 400), // and the next one 30 min after the last inside, 5 min past the end
    ];
    const gaps = build([device()], rows).devices[0]!.gaps;
    expect(gaps).toEqual([
      { fromMs: start, toMs: at(15) },
      { fromMs: at(2855), toMs: end },
    ]);
  });
});
