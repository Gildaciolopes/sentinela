import type { AlarmCode, DiagnosisOutput } from '@sentinela/schemas';
import { DISCLAIMER_PT } from '../ai/prompts.js';
import {
  alarmLabel,
  anomalyValueLine,
  escapeHtml,
  formatAlarmValue,
  formatLocal,
  probeLabel,
} from './labels.js';

/** What a message needs. Built from one tenant's rows only; the templates add nothing else. */
export interface AlarmMailInput {
  kind: 'OPEN' | 'REMINDER' | 'CLOSE';
  /** REMINDER: 1-based number and the configured maximum. */
  sequence: number;
  reminderMax: number;
  recipientName: string;
  siteId: string;
  siteName: string;
  timezone: string;
  deviceName: string;
  code: AlarmCode;
  channel: number;
  peakValue: number | null;
  threshold: number | null;
  openedAt: Date;
  closedAt: Date | null;
  webUrl: string;
  /** Personal link; OPEN and REMINDER only. */
  ackUrl: string | null;
  /** CLOSE: who acknowledged, if anyone. */
  ack: { name: string; at: Date } | null;
  /** CLOSE: the AI diagnosis when one was stored (status ok); never waited for. */
  diagnosis?: DiagnosisOutput | null;
}

export interface MailContent {
  subject: string;
  text: string;
  html: string;
}

export const dashboardUrl = (webUrl: string, siteId: string): string =>
  `${webUrl}/dashboard/sites/${encodeURIComponent(siteId)}`;

export const ackUrl = (webUrl: string, token: string): string =>
  `${webUrl}/ack?token=${encodeURIComponent(token)}`;

function subjectOf(i: AlarmMailInput): string {
  const what = `${alarmLabel(i.code, i.channel).pt} — ${i.siteName} / ${i.deviceName}`;
  if (i.kind === 'OPEN') return `[Sentinela] ALARME: ${what}`;
  if (i.kind === 'REMINDER') {
    return `[Sentinela] LEMBRETE ${i.sequence}/${i.reminderMax}: ${what}`;
  }
  return `[Sentinela] NORMALIZADO: ${what}`;
}

function lead(i: AlarmMailInput): { pt: string; en: string } {
  const label = alarmLabel(i.code, i.channel);
  if (i.kind === 'OPEN') {
    return {
      pt: `Um alarme foi aberto em ${i.siteName}.`,
      en: `An alarm opened at ${i.siteName}: ${label.en}.`,
    };
  }
  if (i.kind === 'REMINDER') {
    return {
      pt: `O alarme continua aberto e ninguém o reconheceu (lembrete ${i.sequence} de ${i.reminderMax}).`,
      en: `The alarm is still open and nobody has acknowledged it (reminder ${i.sequence} of ${i.reminderMax}).`,
    };
  }
  return {
    pt: `O alarme foi encerrado em ${i.siteName}.`,
    en: `The alarm closed at ${i.siteName}: ${label.en}.`,
  };
}

function valueRows(i: AlarmMailInput): [string, string | null][] {
  const peakLabel = i.kind === 'CLOSE' ? 'Valor máximo' : 'Valor';
  if (i.code === 'ANOMALY') return [[peakLabel, anomalyValueLine(i.peakValue, i.threshold)]];
  return [
    [peakLabel, formatAlarmValue(i.code, i.peakValue)],
    ['Limite', formatAlarmValue(i.code, i.threshold)],
  ];
}

/** Label/value rows, in order; null values are left out. */
function rows(i: AlarmMailInput): [string, string][] {
  const out: [string, string | null][] = [
    ['Local', i.siteName],
    ['Dispositivo', i.deviceName],
    ['Alarme', alarmLabel(i.code, i.channel).pt],
    ['Sonda', probeLabel(i.code, i.channel)],
    ...valueRows(i),
    ['Aberto em', formatLocal(i.openedAt, i.timezone)],
    ['Encerrado em', i.closedAt ? formatLocal(i.closedAt, i.timezone) : null],
  ];
  return out.filter((r): r is [string, string] => r[1] !== null);
}

function ackLine(i: AlarmMailInput): string | null {
  if (i.kind !== 'CLOSE') return null;
  return i.ack
    ? `Reconhecido por ${i.ack.name} em ${formatLocal(i.ack.at, i.timezone)}.`
    : 'Ninguém reconheceu este alarme.';
}

const CAUSE_PT: Record<DiagnosisOutput['causeCategory'], string> = {
  door_or_usage: 'porta ou uso',
  power_supply: 'energia elétrica',
  refrigerant_or_compressor: 'gás refrigerante ou compressor',
  condenser_or_airflow: 'condensador ou ventilação',
  evaporator_or_defrost: 'evaporador ou degelo',
  fan_or_bearing: 'ventilador ou rolamento',
  sensor_or_installation: 'sensor ou instalação',
  thermostat_or_settings: 'termostato ou ajustes',
  unknown: 'indefinida',
};
const URGENCY_PT: Record<DiagnosisOutput['urgency'], string> = {
  low: 'baixa',
  medium: 'média',
  high: 'alta',
  critical: 'crítica',
};

/** The diagnosis block of the closing e-mail: label/value lines, then the disclaimer. */
export function diagnosisLines(d: DiagnosisOutput): [string, string][] {
  return [
    ['Causa provável', `${d.likelyCause} (${CAUSE_PT[d.causeCategory]})`],
    ['Urgência', URGENCY_PT[d.urgency]],
    ['Ação recomendada', d.recommendedAction],
    ['Confiança', `${Math.round(d.confidence * 100)}%`],
  ];
}

export function buildAlarmMail(i: AlarmMailInput): MailContent {
  const { pt, en } = lead(i);
  const dash = dashboardUrl(i.webUrl, i.siteId);
  const table = rows(i);
  const ack = ackLine(i);
  const diag = i.kind === 'CLOSE' && i.diagnosis ? diagnosisLines(i.diagnosis) : null;

  const text = [
    `Olá, ${i.recipientName}.`,
    '',
    pt,
    '',
    ...table.map(([k, v]) => `${k}: ${v}`),
    ...(ack ? ['', ack] : []),
    ...(diag
      ? ['', 'Diagnóstico automático (IA):', ...diag.map(([k, v]) => `${k}: ${v}`), DISCLAIMER_PT]
      : []),
    '',
    `Painel: ${dash}`,
    ...(i.ackUrl
      ? [
          '',
          'Reconhecer este alarme (link pessoal, válido por 72 horas, uso único):',
          i.ackUrl,
          'Abrir o link mostra o alarme; só confirmar o reconhecimento o registra.',
        ]
      : []),
    '',
    '---',
    `English: ${en}${i.ackUrl ? ' Use your personal link above to acknowledge it (72 hours, single use).' : ''}`,
  ].join('\n');

  const htmlRows = table
    .map(
      ([k, v]) =>
        `<tr><td style="padding:2px 12px 2px 0;color:#555">${escapeHtml(k)}</td><td style="padding:2px 0"><strong>${escapeHtml(v)}</strong></td></tr>`,
    )
    .join('');
  const html = [
    '<!doctype html><html lang="pt-BR"><body style="font-family:system-ui,sans-serif;line-height:1.45;color:#111">',
    `<p>Olá, ${escapeHtml(i.recipientName)}.</p>`,
    `<p>${escapeHtml(pt)}</p>`,
    `<table style="border-collapse:collapse">${htmlRows}</table>`,
    ack ? `<p>${escapeHtml(ack)}</p>` : '',
    diag
      ? `<h4 style="margin-bottom:4px">Diagnóstico automático (IA)</h4><table style="border-collapse:collapse">${diag
          .map(
            ([k, v]) =>
              `<tr><td style="padding:2px 12px 2px 0;color:#555;vertical-align:top">${escapeHtml(k)}</td><td style="padding:2px 0">${escapeHtml(v)}</td></tr>`,
          )
          .join('')}</table><p><small>${escapeHtml(DISCLAIMER_PT)}</small></p>`
      : '',
    `<p><a href="${escapeHtml(dash)}">Abrir o painel</a></p>`,
    i.ackUrl
      ? `<p><a href="${escapeHtml(i.ackUrl)}"><strong>Reconhecer este alarme</strong></a><br><small>Link pessoal, válido por 72 horas, uso único. Abrir o link mostra o alarme; só confirmar o reconhecimento o registra.</small></p>`
      : '',
    `<hr><p><small>English: ${escapeHtml(en)}${i.ackUrl ? ' Use your personal link above to acknowledge it (72 hours, single use).' : ''}</small></p>`,
    '</body></html>',
  ].join('');

  return { subject: subjectOf(i), text, html };
}

export interface DigestAlarm {
  code: AlarmCode;
  deviceName: string;
  channel: number;
  openedAt: Date;
  closedAt: Date | null;
  /** Whether it opened and/or closed inside the summarised day. */
  openedInDay: boolean;
  closedInDay: boolean;
  ackedByName: string | null;
}

export interface DigestInput {
  recipientName: string;
  /** Local day summarised, `YYYY-MM-DD`. */
  date: string;
  /** Time zone used for the day and for the times shown. */
  timezone: string;
  webUrl: string;
  sites: { siteId: string; siteName: string; alarms: DigestAlarm[] }[];
}

export function digestTotals(input: Pick<DigestInput, 'sites'>): {
  opened: number;
  closed: number;
  stillOpen: number;
} {
  let opened = 0;
  let closed = 0;
  let stillOpen = 0;
  for (const s of input.sites) {
    for (const a of s.alarms) {
      if (a.openedInDay) opened++;
      if (a.closedInDay) closed++;
      if (a.closedAt === null) stillOpen++;
    }
  }
  return { opened, closed, stillOpen };
}

function dateBr(date: string): string {
  const [y, m, d] = date.split('-');
  return `${d}/${m}/${y}`;
}

export function buildDigestMail(i: DigestInput): MailContent {
  const t = digestTotals(i);
  const subject = `[Sentinela] Resumo de ${dateBr(i.date)}: ${t.opened} aberto(s), ${t.closed} encerrado(s), ${t.stillOpen} ainda aberto(s)`;
  const lineOf = (a: DigestAlarm): string => {
    const state = a.closedAt ? `encerrado ${formatLocal(a.closedAt, i.timezone)}` : 'ainda aberto';
    const probe = probeLabel(a.code, a.channel);
    const ack = a.ackedByName ? `reconhecido por ${a.ackedByName}` : 'sem reconhecimento';
    return `${alarmLabel(a.code, a.channel).pt} (${a.deviceName}${probe ? `, ${probe}` : ''}): aberto ${formatLocal(a.openedAt, i.timezone)}, ${state}, ${ack}`;
  };

  const text = [
    `Olá, ${i.recipientName}.`,
    '',
    `Resumo dos alarmes de ${dateBr(i.date)}: ${t.opened} aberto(s), ${t.closed} encerrado(s), ${t.stillOpen} ainda aberto(s).`,
    ...i.sites.flatMap((s) => [
      '',
      `${s.siteName} — ${dashboardUrl(i.webUrl, s.siteId)}`,
      ...s.alarms.map((a) => `  - ${lineOf(a)}`),
    ]),
    '',
    '---',
    `English: daily summary for ${i.date}: ${t.opened} opened, ${t.closed} closed, ${t.stillOpen} still open.`,
  ].join('\n');

  const html = [
    '<!doctype html><html lang="pt-BR"><body style="font-family:system-ui,sans-serif;line-height:1.45;color:#111">',
    `<p>Olá, ${escapeHtml(i.recipientName)}.</p>`,
    `<p>Resumo dos alarmes de ${escapeHtml(dateBr(i.date))}: ${t.opened} aberto(s), ${t.closed} encerrado(s), ${t.stillOpen} ainda aberto(s).</p>`,
    ...i.sites.map(
      (s) =>
        `<h3 style="margin-bottom:4px"><a href="${escapeHtml(dashboardUrl(i.webUrl, s.siteId))}">${escapeHtml(s.siteName)}</a></h3><ul>${s.alarms
          .map((a) => `<li>${escapeHtml(lineOf(a))}</li>`)
          .join('')}</ul>`,
    ),
    `<hr><p><small>English: daily summary for ${escapeHtml(i.date)}: ${t.opened} opened, ${t.closed} closed, ${t.stillOpen} still open.</small></p>`,
    '</body></html>',
  ].join('');

  return { subject, text, html };
}
