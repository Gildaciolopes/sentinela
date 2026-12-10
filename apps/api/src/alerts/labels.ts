import type { AlarmCode } from '@sentinela/schemas';

/** Wording of the e-mails (pt-BR first, with an English line). */
export const ALARM_LABEL: Record<AlarmCode, { pt: string; en: string }> = {
  TEMP_HIGH: { pt: 'Temperatura alta', en: 'High temperature' },
  TEMP_LOW: { pt: 'Temperatura baixa', en: 'Low temperature' },
  PROBE_FAULT: { pt: 'Falha de sonda', en: 'Probe fault' },
  DOOR_OPEN: { pt: 'Porta aberta', en: 'Door open' },
  POWER_LOSS: { pt: 'Falta de energia', en: 'Power loss' },
  DEVICE_SILENT: { pt: 'Dispositivo sem comunicação', en: 'Device silent' },
  // Overridden per channel by alarmLabel(); this is the channel-less fallback.
  ANOMALY: { pt: 'Comportamento anormal do compressor', en: 'Abnormal compressor behaviour' },
};

const ANOMALY_CHANNEL_LABEL: Record<number, { pt: string; en: string }> = {
  0: {
    pt: 'Comportamento anormal do compressor (som)',
    en: 'Abnormal compressor behaviour (sound)',
  },
  1: {
    pt: 'Comportamento anormal do compressor (vibração)',
    en: 'Abnormal compressor behaviour (vibration)',
  },
};

/** The wording of an alarm; ANOMALY names its channel (sound or vibration). */
export function alarmLabel(code: AlarmCode, channel: number): { pt: string; en: string } {
  return (code === 'ANOMALY' ? ANOMALY_CHANNEL_LABEL[channel] : undefined) ?? ALARM_LABEL[code];
}

const TEMP_CODES: ReadonlySet<AlarmCode> = new Set(['TEMP_HIGH', 'TEMP_LOW']);

function num(n: number): string {
  return (Math.round(n * 10) / 10).toString().replace('.', ',');
}

function num2(n: number): string {
  return (Math.round(n * 100) / 100).toFixed(2).replace('.', ',');
}

/** °C for temperature codes, minutes for DOOR_OPEN, null otherwise (ANOMALY: see anomalyValueLine); null when there is no value. */
export function formatAlarmValue(code: AlarmCode, value: number | null): string | null {
  if (value === null) return null;
  if (TEMP_CODES.has(code)) return `${num(value)} °C`;
  if (code === 'DOOR_OPEN') return `${num(value)} min`;
  return null;
}

/** `pontuação 7,42 (limite 4,00)` for an ANOMALY alarm; the limit part is left out when unknown. */
export function anomalyValueLine(score: number | null, threshold: number | null): string | null {
  if (score === null) return null;
  return `pontuação ${num2(score)}${threshold === null ? '' : ` (limite ${num2(threshold)})`}`;
}

/** The probe a channel refers to; door, power and silence alarms have none worth naming. */
export function probeLabel(code: AlarmCode, channel: number): string | null {
  return TEMP_CODES.has(code) || code === 'PROBE_FAULT' ? `Sonda ${channel + 1}` : null;
}

function format(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone,
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(at);
}

/** Local date and time in the site's zone, e.g. `10/12/2026 14:30 (America/Sao_Paulo)`. */
export function formatLocal(at: Date, timezone: string): string {
  try {
    return `${format(at, timezone)} (${timezone})`;
  } catch {
    return `${format(at, 'UTC')} (UTC)`;
  }
}

export function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
