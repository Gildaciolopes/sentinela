import type { ReportLocale } from '@sentinela/schemas';

/** Every printed string of the temperature report, per locale. Product names stay untranslated. */
export interface ReportStrings {
  documentTitle: string;
  kicker: string;
  company: string;
  site: string;
  timeZone: string;
  period: string;
  periodTo: string;
  periodValue: (days: number) => string;
  generatedAt: string;
  equipment: string;
  probe: (n: number) => string;
  serial: string;
  limits: string;
  limitHigh: string;
  limitLow: string;
  limitNone: string;
  limitSource: Record<'config' | 'alarm' | 'none', string>;
  /** Header of a probe whose limits changed within the period: "until 20/03 14:05: ...". */
  limitsUntil: (to: string) => string;
  limitsFromUntil: (from: string, to: string) => string;
  limitsThen: string;
  limitsChangedNote: string;
  outsideGapsNote: string;
  colDate: string;
  colMin: string;
  colMax: string;
  colAvg: string;
  col08: string;
  col16: string;
  colOutside: string;
  colReadings: string;
  noReadings: string;
  noLimitsNote: string;
  tableNote: string;
  weekdays: readonly string[];
  months: readonly string[];
  continued: string;
  alarmsTitle: string;
  alarmsNone: string;
  colOpened: string;
  colClosed: string;
  colAlarm: string;
  colEquipment: string;
  colPeak: string;
  colAck: string;
  ongoing: string;
  notAcknowledged: string;
  acknowledgedBy: (name: string, when: string, viaEmail: boolean) => string;
  alarmCodes: Record<string, string>;
  gapsTitle: string;
  gapsNone: string;
  gapsNote: string;
  colGapFrom: string;
  colGapTo: string;
  colDuration: string;
  moreGaps: (n: number) => string;
  summaryTitle: string;
  colDaysOk: string;
  colDaysOut: string;
  colDaysNone: string;
  colMinutesOutside: string;
  summaryTotals: (t: {
    minutesOutside: string;
    alarms: number;
    unacknowledged: number;
    gaps: number;
    gapTime: string;
  }) => string;
  signatureTitle: string;
  responsible: string;
  signature: string;
  date: string;
  page: (n: number, total: number) => string;
  hours: string;
  minutes: string;
}

const ptCodes = {
  TEMP_HIGH: 'Temperatura alta',
  TEMP_LOW: 'Temperatura baixa',
  PROBE_FAULT: 'Falha de sonda',
  DOOR_OPEN: 'Porta aberta',
  POWER_LOSS: 'Falta de energia',
  DEVICE_SILENT: 'Dispositivo sem comunicação',
  ANOMALY: 'Comportamento anormal do compressor',
  ANOMALY_0: 'Comportamento anormal do compressor (som)',
  ANOMALY_1: 'Comportamento anormal do compressor (vibração)',
} as const;

const enCodes = {
  TEMP_HIGH: 'High temperature',
  TEMP_LOW: 'Low temperature',
  PROBE_FAULT: 'Probe fault',
  DOOR_OPEN: 'Door open',
  POWER_LOSS: 'Power loss',
  DEVICE_SILENT: 'Device silent',
  ANOMALY: 'Abnormal compressor behaviour',
  ANOMALY_0: 'Abnormal compressor behaviour (sound)',
  ANOMALY_1: 'Abnormal compressor behaviour (vibration)',
} as const;

const pt: ReportStrings = {
  documentTitle: 'Registro de temperatura',
  kicker: 'SENTINELA · REGISTRO DE TEMPERATURA',
  company: 'Empresa',
  site: 'Local',
  timeZone: 'Fuso horário',
  period: 'Período',
  periodTo: 'a',
  periodValue: (n) => `${n} ${n === 1 ? 'dia' : 'dias'}`,
  generatedAt: 'Gerado em',
  equipment: 'Equipamento',
  probe: (n) => `Sonda ${n}`,
  serial: 'Nº de série',
  limits: 'Limites',
  limitHigh: 'máx',
  limitLow: 'mín',
  limitNone: 'sem limite',
  limitSource: {
    config: 'configuração aplicada no dispositivo',
    alarm: 'últimos limites de alarme',
    none: 'limites não configurados',
  },
  limitsUntil: (to) => `até ${to}`,
  limitsFromUntil: (from, to) => `de ${from} até ${to}`,
  limitsThen: 'depois',
  limitsChangedNote:
    'Os limites mudaram no período: minutos fora e valores em negrito usam os limites em vigor no momento de cada leitura.',
  outsideGapsNote: 'Minutos fora não incluem períodos sem comunicação (ver lista de falhas).',
  colDate: 'Data',
  colMin: 'Mín (°C)',
  colMax: 'Máx (°C)',
  colAvg: 'Média (°C)',
  col08: '08:00 (°C)',
  col16: '16:00 (°C)',
  colOutside: 'Min fora',
  colReadings: 'Leituras',
  noReadings: 'sem leituras',
  noLimitsNote: 'Sem limites configurados: minutos fora dos limites não calculados.',
  tableNote:
    'Leituras de 08:00 e 16:00: a mais próxima do horário, até 30 min de diferença. Valores fora dos limites em negrito.',
  weekdays: ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'],
  months: ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'],
  continued: 'continuação',
  alarmsTitle: 'Alarmes do período',
  alarmsNone: 'Nenhum alarme no período.',
  colOpened: 'Início',
  colClosed: 'Fim',
  colAlarm: 'Alarme',
  colEquipment: 'Equipamento',
  colPeak: 'Pico / limite (°C)',
  colAck: 'Reconhecimento',
  ongoing: 'em andamento',
  notAcknowledged: 'não reconhecido',
  acknowledgedBy: (name, when, viaEmail) =>
    `${name || '—'} em ${when}${viaEmail ? ' (link do e-mail)' : ''}`,
  alarmCodes: ptCodes,
  gapsTitle: 'Lacunas de comunicação',
  gapsNone: 'Nenhuma lacuna de 15 min ou mais no período.',
  gapsNote: 'Intervalos de 15 min ou mais sem telemetria do dispositivo.',
  colGapFrom: 'Início',
  colGapTo: 'Fim',
  colDuration: 'Duração',
  moreGaps: (n) => `e mais ${n} ${n === 1 ? 'lacuna' : 'lacunas'}`,
  summaryTitle: 'Resumo',
  colDaysOk: 'Dias dentro dos limites',
  colDaysOut: 'Dias fora',
  colDaysNone: 'Dias sem leituras',
  colMinutesOutside: 'Min fora (total)',
  summaryTotals: (t) =>
    `Total fora dos limites: ${t.minutesOutside} min. Alarmes: ${t.alarms} (${t.unacknowledged} sem reconhecimento). Lacunas de comunicação: ${t.gaps} (${t.gapTime}).`,
  signatureTitle: 'Responsável',
  responsible: 'Responsável (nome)',
  signature: 'Assinatura',
  date: 'Data',
  page: (n, total) => `Página ${n} de ${total}`,
  hours: 'h',
  minutes: 'min',
};

const en: ReportStrings = {
  documentTitle: 'Temperature log',
  kicker: 'SENTINELA · TEMPERATURE LOG',
  company: 'Company',
  site: 'Site',
  timeZone: 'Time zone',
  period: 'Period',
  periodTo: 'to',
  periodValue: (n) => `${n} ${n === 1 ? 'day' : 'days'}`,
  generatedAt: 'Generated at',
  equipment: 'Equipment',
  probe: (n) => `Probe ${n}`,
  serial: 'Serial no.',
  limits: 'Limits',
  limitHigh: 'max',
  limitLow: 'min',
  limitNone: 'no limit',
  limitSource: {
    config: 'configuration applied on the device',
    alarm: 'latest alarm thresholds',
    none: 'limits not configured',
  },
  limitsUntil: (to) => `until ${to}`,
  limitsFromUntil: (from, to) => `from ${from} until ${to}`,
  limitsThen: 'then',
  limitsChangedNote:
    'The limits changed during the period: minutes outside and values in bold use the limits in force at the time of each reading.',
  outsideGapsNote:
    'Minutes outside do not include periods without communication (see the list of gaps).',
  colDate: 'Date',
  colMin: 'Min (°C)',
  colMax: 'Max (°C)',
  colAvg: 'Avg (°C)',
  col08: '08:00 (°C)',
  col16: '16:00 (°C)',
  colOutside: 'Min outside',
  colReadings: 'Readings',
  noReadings: 'no readings',
  noLimitsNote: 'No limits configured: minutes outside the limits are not computed.',
  tableNote:
    'Readings at 08:00 and 16:00: the nearest one, at most 30 min away. Values outside the limits in bold.',
  weekdays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  months: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  continued: 'continued',
  alarmsTitle: 'Alarms in the period',
  alarmsNone: 'No alarms in the period.',
  colOpened: 'Opened',
  colClosed: 'Closed',
  colAlarm: 'Alarm',
  colEquipment: 'Equipment',
  colPeak: 'Peak / limit (°C)',
  colAck: 'Acknowledgement',
  ongoing: 'ongoing',
  notAcknowledged: 'not acknowledged',
  acknowledgedBy: (name, when, viaEmail) =>
    `${name || '—'} at ${when}${viaEmail ? ' (e-mail link)' : ''}`,
  alarmCodes: enCodes,
  gapsTitle: 'Communication gaps',
  gapsNone: 'No gap of 15 min or more in the period.',
  gapsNote: 'Intervals of 15 min or more without telemetry from the device.',
  colGapFrom: 'From',
  colGapTo: 'To',
  colDuration: 'Duration',
  moreGaps: (n) => `and ${n} more ${n === 1 ? 'gap' : 'gaps'}`,
  summaryTitle: 'Summary',
  colDaysOk: 'Days within limits',
  colDaysOut: 'Days outside',
  colDaysNone: 'Days without readings',
  colMinutesOutside: 'Min outside (total)',
  summaryTotals: (t) =>
    `Total outside the limits: ${t.minutesOutside} min. Alarms: ${t.alarms} (${t.unacknowledged} not acknowledged). Communication gaps: ${t.gaps} (${t.gapTime}).`,
  signatureTitle: 'Responsible person',
  responsible: 'Responsible person (name)',
  signature: 'Signature',
  date: 'Date',
  page: (n, total) => `Page ${n} of ${total}`,
  hours: 'h',
  minutes: 'min',
};

export const REPORT_STRINGS: Record<ReportLocale, ReportStrings> = { 'pt-BR': pt, en };
