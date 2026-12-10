import { describe, expect, it } from 'vitest';
import { buildAlarmMail, buildDigestMail, type AlarmMailInput } from '../src/alerts/templates.js';
import { PrismaMessageLoader } from '../src/alerts/prisma-mail.js';
import type { DigestPlanner } from '../src/alerts/digest.js';
import type { NotificationRecord } from '../src/alerts/mail-sender.js';
import { STORED_ALARM_CODES } from '@sentinela/schemas';
import { ALARM_LABEL } from '../src/alerts/labels.js';
import { REPORT_STRINGS } from '../src/reports/strings.js';
import { checkTenantScope } from '../src/db/tenant-scope.js';
import { digestWindow, dayRange } from '../src/alerts/schedule.js';

const base: AlarmMailInput = {
  kind: 'OPEN',
  sequence: 0,
  reminderMax: 3,
  recipientName: 'Ana Souza',
  siteId: 'site-centro',
  siteName: 'Padaria Centro',
  timezone: 'America/Sao_Paulo',
  deviceName: 'Câmara fria',
  code: 'TEMP_HIGH',
  channel: 1,
  peakValue: 9.34,
  threshold: 8,
  openedAt: new Date('2026-12-10T17:30:00Z'), // 14:30 in São Paulo
  closedAt: null,
  webUrl: 'https://app.example',
  ackUrl: 'https://app.example/ack?token=tok123',
  ack: null,
};

describe('alarm e-mail', () => {
  it('OPEN: subject, values with units, local time, links, English line', () => {
    const m = buildAlarmMail(base);
    expect(m.subject).toBe('[Sentinela] ALARME: Temperatura alta — Padaria Centro / Câmara fria');
    for (const part of [
      'Padaria Centro',
      'Câmara fria',
      'Sonda 2',
      '9,3 °C',
      '8 °C',
      '10/12/2026, 14:30 (America/Sao_Paulo)',
      'https://app.example/dashboard/sites/site-centro',
      'https://app.example/ack?token=tok123',
      'English:',
    ]) {
      expect(m.text, part).toContain(part);
    }
    expect(m.html).toContain('href="https://app.example/ack?token=tok123"');
  });

  it('door alarms show minutes and no probe', () => {
    const m = buildAlarmMail({
      ...base,
      code: 'DOOR_OPEN',
      channel: 0,
      peakValue: 5,
      threshold: 3,
    });
    expect(m.subject).toContain('Porta aberta');
    expect(m.text).toContain('Valor: 5 min');
    expect(m.text).not.toContain('Sonda');
  });

  it('anomaly alarms name the channel and show the score with its limit', () => {
    const sound = buildAlarmMail({
      ...base,
      code: 'ANOMALY',
      channel: 0,
      peakValue: 7.416,
      threshold: 4,
    });
    expect(sound.subject).toBe(
      '[Sentinela] ALARME: Comportamento anormal do compressor (som) — Padaria Centro / Câmara fria',
    );
    expect(sound.text).toContain('Alarme: Comportamento anormal do compressor (som)');
    expect(sound.text).toContain('Valor: pontuação 7,42 (limite 4,00)');
    expect(sound.text).not.toContain('Sonda');
    expect(sound.text).not.toContain('Limite:');
    expect(sound.text).toContain('Abnormal compressor behaviour (sound)');

    const vib = buildAlarmMail({ ...base, kind: 'CLOSE', code: 'ANOMALY', channel: 1 });
    expect(vib.subject).toContain('Comportamento anormal do compressor (vibração)');
    expect(vib.text).toContain('Valor máximo: pontuação 9,34 (limite 8,00)');
    expect(vib.text).toContain('Abnormal compressor behaviour (vibration)');
  });

  it('REMINDER carries the numbered subject and the ack link; CLOSE carries no link', () => {
    const r = buildAlarmMail({ ...base, kind: 'REMINDER', sequence: 2 });
    expect(r.subject).toBe(
      '[Sentinela] LEMBRETE 2/3: Temperatura alta — Padaria Centro / Câmara fria',
    );
    expect(r.text).toContain('/ack?token=');
    const c = buildAlarmMail({
      ...base,
      kind: 'CLOSE',
      ackUrl: null,
      closedAt: new Date('2026-12-10T18:00:00Z'),
    });
    expect(c.subject).toContain('NORMALIZADO');
    expect(c.text).not.toContain('/ack?token=');
    expect(c.html).not.toContain('/ack?token=');
    expect(c.text).toContain('Ninguém reconheceu');
  });

  it('CLOSE says who acknowledged', () => {
    const c = buildAlarmMail({
      ...base,
      kind: 'CLOSE',
      ackUrl: null,
      closedAt: new Date('2026-12-10T18:00:00Z'),
      ack: { name: 'Bruno Lima', at: new Date('2026-12-10T17:40:00Z') },
    });
    expect(c.text).toContain('Reconhecido por Bruno Lima');
  });

  it('escapes HTML in names', () => {
    const m = buildAlarmMail({ ...base, deviceName: '<script>x</script>', recipientName: 'A&B' });
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&lt;script&gt;');
    expect(m.html).toContain('A&amp;B');
  });

  it('uses no external images or stylesheets', () => {
    const m = buildAlarmMail(base);
    expect(m.html).not.toMatch(/<img|<link|src=|url\(|@import/);
  });

  it('contains only what its input carries (no other tenant data can leak in)', () => {
    const other = { siteName: 'Loja Praia', email: 'owner@polar.example', token: 'POLAR-TOKEN' };
    const m = buildAlarmMail(base);
    for (const v of Object.values(other)) {
      expect(m.text).not.toContain(v);
      expect(m.html).not.toContain(v);
      expect(m.subject).not.toContain(v);
    }
  });
});

describe('PrismaMessageLoader is tenant-scoped', () => {
  it('a notification of tenant A never loads the alarm of tenant B', async () => {
    const seen: unknown[] = [];
    const prisma = {
      client: {
        alarm: {
          findFirst: (args: { where: { id: string; tenantId: string } }) => {
            checkTenantScope('Alarm', 'findFirst', args);
            seen.push(args.where);
            // the only alarm lives in tenant B
            return Promise.resolve(
              args.where.tenantId === 'tenant-b' ? { id: args.where.id } : null,
            );
          },
        },
      },
    };
    const loader = new PrismaMessageLoader(
      prisma as never,
      { webUrl: 'https://app.example', reminderMax: 3 } as never,
      {} as DigestPlanner,
    );
    const n: NotificationRecord = {
      id: 'n1',
      tenantId: 'tenant-a',
      alarmId: 'alarm-of-b',
      recipientKind: 'USER',
      recipientId: 'u1',
      email: 'a@x.test',
      kind: 'OPEN',
      sequence: 0,
      digestDate: null,
      status: 'QUEUED',
    };
    expect(await loader.load(n, new Date())).toEqual({ skip: 'alarm-gone' });
    expect(seen).toEqual([{ id: 'alarm-of-b', tenantId: 'tenant-a' }]);
  });
});

describe('digest window and time zones', () => {
  it('São Paulo: eligible from 07:00 local (10:00 UTC) through 10:59, summarising the previous local day', () => {
    const w = (iso: string) => digestWindow(new Date(iso), 'America/Sao_Paulo');
    expect(w('2026-12-10T09:59:00Z').eligible).toBe(false);
    expect(w('2026-12-10T10:00:00Z').eligible).toBe(true);
    expect(w('2026-12-10T13:59:00Z').eligible).toBe(true);
    expect(w('2026-12-10T14:00:00Z').eligible).toBe(false);
    const ok = w('2026-12-10T10:00:00Z');
    expect(ok.date).toBe('2026-12-09');
    expect(ok.start.toISOString()).toBe('2026-12-09T03:00:00.000Z');
    expect(ok.end.toISOString()).toBe('2026-12-10T03:00:00.000Z');
  });

  it('the local day, not the UTC day, decides the date', () => {
    // 02:00 UTC on the 10th is still the 9th in São Paulo (23:00): not 07:xx, so not eligible.
    const early = digestWindow(new Date('2026-12-10T02:00:00Z'), 'America/Sao_Paulo');
    expect(early.eligible).toBe(false);
    expect(early.date).toBe('2026-12-08');
    // Tokyo is a day ahead: 22:00 UTC on the 9th is 07:00 on the 10th there.
    const tokyo = digestWindow(new Date('2026-12-09T22:00:00Z'), 'Asia/Tokyo');
    expect(tokyo.eligible).toBe(true);
    expect(tokyo.date).toBe('2026-12-09');
    expect(tokyo.start.toISOString()).toBe('2026-12-08T15:00:00.000Z');
  });

  it('a daylight-saving day is 23 or 25 hours long', () => {
    const spring = dayRange('2026-03-08', 'America/New_York'); // clocks go forward
    expect((spring.end.getTime() - spring.start.getTime()) / 3_600_000).toBe(23);
    const autumn = dayRange('2026-11-01', 'America/New_York');
    expect((autumn.end.getTime() - autumn.start.getTime()) / 3_600_000).toBe(25);
  });

  it('dayRange agrees with digestWindow, and an unknown zone falls back to UTC', () => {
    const w = digestWindow(new Date('2026-12-10T10:00:00Z'), 'America/Sao_Paulo');
    const r = dayRange(w.date, 'America/Sao_Paulo');
    expect([r.start, r.end]).toEqual([w.start, w.end]);
    expect(dayRange('2026-12-09', 'Not/AZone').start.toISOString()).toBe(
      '2026-12-09T00:00:00.000Z',
    );
    expect(() => digestWindow(new Date(), 'Not/AZone')).not.toThrow();
  });
});

describe('digest e-mail', () => {
  it('lists the alarms by site with totals', () => {
    const m = buildDigestMail({
      recipientName: 'Marina',
      date: '2026-12-09',
      timezone: 'America/Sao_Paulo',
      webUrl: 'https://app.example',
      sites: [
        {
          siteId: 's1',
          siteName: 'Padaria Centro',
          alarms: [
            {
              code: 'DOOR_OPEN',
              deviceName: 'Câmara fria',
              channel: 0,
              openedAt: new Date('2026-12-09T15:00:00Z'),
              closedAt: new Date('2026-12-09T15:20:00Z'),
              openedInDay: true,
              closedInDay: true,
              ackedByName: 'Ana',
            },
            {
              code: 'TEMP_HIGH',
              deviceName: 'Balcão',
              channel: 0,
              openedAt: new Date('2026-12-09T20:00:00Z'),
              closedAt: null,
              openedInDay: true,
              closedInDay: false,
              ackedByName: null,
            },
          ],
        },
      ],
    });
    expect(m.subject).toBe(
      '[Sentinela] Resumo de 09/12/2026: 2 aberto(s), 1 encerrado(s), 1 ainda aberto(s)',
    );
    expect(m.text).toContain('Padaria Centro');
    expect(m.text).toContain('reconhecido por Ana');
    expect(m.text).toContain('ainda aberto, sem reconhecimento');
    expect(m.text).toContain('https://app.example/dashboard/sites/s1');
  });
});

const ptReport = REPORT_STRINGS['pt-BR'];
const enReport = REPORT_STRINGS.en;

describe('alarm labels', () => {
  it('every stored code has an e-mail label and a PDF label in both languages', () => {
    for (const code of STORED_ALARM_CODES) {
      expect(ALARM_LABEL[code], code).toBeDefined();
      expect(ptReport.alarmCodes[code], code).toBeTruthy();
      expect(enReport.alarmCodes[code], code).toBeTruthy();
    }
    expect(Object.keys(ptReport.alarmCodes).sort()).toEqual(
      Object.keys(enReport.alarmCodes).sort(),
    );
  });

  it('anomaly channels have a PDF label per channel', () => {
    expect(ptReport.alarmCodes.ANOMALY_0).toBe('Comportamento anormal do compressor (som)');
    expect(ptReport.alarmCodes.ANOMALY_1).toBe('Comportamento anormal do compressor (vibração)');
    expect(enReport.alarmCodes.ANOMALY_0).toBe('Abnormal compressor behaviour (sound)');
    expect(enReport.alarmCodes.ANOMALY_1).toBe('Abnormal compressor behaviour (vibration)');
  });
});
