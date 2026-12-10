import { SeriesRangeSchema, STORED_ALARM_CODES } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';

import en from '../messages/en.json';
import ptBR from '../messages/pt-BR.json';
import { riskPresentation } from '@/lib/overview';

describe.each([
  ['en', en],
  ['pt-BR', ptBR],
])('dashboard messages (%s)', (_name, m) => {
  it('has a chip label for every risk kind', () => {
    const kinds = ([0, 1, 2, 3, 4, 5] as const).map((r) => riskPresentation(r).kind);
    for (const kind of kinds) expect(m.Risk, kind).toHaveProperty(kind);
  });

  it('has a label for every range, alarm code and navigation entry', () => {
    for (const r of SeriesRangeSchema.options) expect(m.Device.range, r).toHaveProperty(r);
    for (const c of STORED_ALARM_CODES) expect(m.Alarms.code, c).toHaveProperty(c);
    for (const k of ['sites', 'alarms', 'platform', 'label']) expect(m.Nav, k).toHaveProperty(k);
  });

  it('covers the alarms page and the device page', () => {
    for (const k of ['tabActive', 'tabHistory', 'filterSite', 'filterCode', 'noMatch']) {
      expect(m.AlarmsPage, k).toHaveProperty(k);
    }
    for (const k of [
      'chartSummary',
      'history',
      'historyNone',
      'historyLimited',
      'limitHigh',
      'limitLow',
    ]) {
      expect(m.Device, k).toHaveProperty(k);
    }
    expect(m.Forbidden).toHaveProperty('device');
    expect(m.Alarms).toHaveProperty('closedAt');
  });
});
