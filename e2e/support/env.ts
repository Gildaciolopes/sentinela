/** Endpoints of the running Compose stack; ports follow `.env.example` defaults. */
const port = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

export const env = {
  webUrl: process.env.WEB_URL ?? `http://localhost:${port('WEB_PORT', 3000)}`,
  apiUrl: process.env.API_URL ?? `http://localhost:${port('API_PORT', 4000)}`,
  mqttUrl: process.env.MQTT_URL ?? `mqtt://localhost:${port('MQTT_PORT', 1883)}`,
  smtpHost: process.env.SMTP_HOST ?? 'localhost',
  smtpPort: port('MAILPIT_SMTP_PORT', 1025),
  mailpitUrl: process.env.MAILPIT_URL ?? `http://localhost:${port('MAILPIT_UI_PORT', 8025)}`,
};
