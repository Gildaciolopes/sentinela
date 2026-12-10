import type { WeeklyReportOutput } from '@sentinela/schemas';
import { escapeHtml } from '../alerts/labels.js';
import { dashboardUrl, type MailContent } from '../alerts/templates.js';
import { DISCLAIMER_PT } from './prompts.js';

const dateBr = (date: string): string => date.split('-').reverse().join('/');

export interface WeeklyMailInput {
  recipientName: string;
  siteId: string;
  siteName: string;
  weekStart: string;
  webUrl: string;
  report: WeeklyReportOutput;
}

const URGENCY_PT = { low: 'baixa', medium: 'média', high: 'alta', critical: 'crítica' } as const;

/** The weekly report e-mail (pt-BR, with a short English line). Pure. */
export function buildWeeklyMail(i: WeeklyMailInput): MailContent {
  const r = i.report;
  const subject = `[Sentinela] Relatório semanal: ${i.siteName} (semana de ${dateBr(i.weekStart)})`;
  const dash = dashboardUrl(i.webUrl, i.siteId);
  const text = [
    `Olá, ${i.recipientName}.`,
    '',
    `Relatório da semana de ${dateBr(i.weekStart)} em ${i.siteName}:`,
    '',
    r.summary,
    ...(r.highlights.length ? ['', 'Destaques:', ...r.highlights.map((h) => `  - ${h}`)] : []),
    ...(r.risks.length
      ? [
          '',
          'Riscos:',
          ...r.risks.map(
            (x) => `  - ${x.equipment} (urgência ${URGENCY_PT[x.urgency]}): ${x.risk}`,
          ),
        ]
      : []),
    ...(r.actions.length ? ['', 'Ações recomendadas:', ...r.actions.map((a) => `  - ${a}`)] : []),
    ...(r.equipment.length
      ? ['', 'Por equipamento:', ...r.equipment.map((e) => `  - ${e.name}: ${e.line}`)]
      : []),
    '',
    `Painel: ${dash}`,
    '',
    DISCLAIMER_PT,
    '',
    '---',
    'English: your weekly refrigeration report (AI-written summary of last week) is above.',
  ].join('\n');
  const list = (items: string[]): string =>
    items.length ? `<ul>${items.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>` : '';
  const html = [
    '<!doctype html><html lang="pt-BR"><body style="font-family:system-ui,sans-serif;line-height:1.45;color:#111">',
    `<p>Olá, ${escapeHtml(i.recipientName)}.</p>`,
    `<p>Relatório da semana de ${escapeHtml(dateBr(i.weekStart))} em <strong>${escapeHtml(i.siteName)}</strong>:</p>`,
    `<p>${escapeHtml(r.summary)}</p>`,
    r.highlights.length ? `<h3>Destaques</h3>${list(r.highlights)}` : '',
    r.risks.length
      ? `<h3>Riscos</h3>${list(r.risks.map((x) => `${x.equipment} (urgência ${URGENCY_PT[x.urgency]}): ${x.risk}`))}`
      : '',
    r.actions.length ? `<h3>Ações recomendadas</h3>${list(r.actions)}` : '',
    r.equipment.length
      ? `<h3>Por equipamento</h3>${list(r.equipment.map((e) => `${e.name}: ${e.line}`))}`
      : '',
    `<p><a href="${escapeHtml(dash)}">Abrir o painel</a></p>`,
    `<p><small>${escapeHtml(DISCLAIMER_PT)}</small></p>`,
    '</body></html>',
  ].join('');
  return { subject, text, html };
}
