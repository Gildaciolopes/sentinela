/** Endpoints of the running Compose stack; ports follow `.env.example` defaults. */
const port = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

export const env = {
  webUrl: process.env.WEB_URL ?? `http://localhost:${port('WEB_PORT', 3000)}`,
  apiUrl: process.env.API_URL ?? `http://localhost:${port('API_PORT', 4000)}`,
  mqttUrl: process.env.MQTT_URL ?? `mqtt://localhost:${port('MQTT_PORT', 1883)}`,
  smtpHost: process.env.SMTP_HOST ?? 'localhost',
  smtpPort: port('MAILPIT_SMTP_PORT', 1025),
  /** Read-only broker account (subscribe sentinela/v1/d/#): how the suite watches device traffic. */
  mqttObserver: {
    username: process.env.MQTT_OBSERVER_USERNAME ?? 'sentinela-observer',
    password: process.env.MQTT_OBSERVER_PASSWORD ?? 'sentinela-dev-mqtt-observer',
  },
  /** LEADS_NOTIFY_EMAIL of the stack (compose default). */
  leadsNotifyEmail: process.env.LEADS_NOTIFY_EMAIL ?? 'leads@sentinela.local',
  mailpitUrl: process.env.MAILPIT_URL ?? `http://localhost:${port('MAILPIT_UI_PORT', 8025)}`,
};

/** Seeded simulator device (development only): username is the device id. */
export const simDevice = {
  deviceId: 'sim-door-01',
  password: process.env.SEED_DEVICE_PASSWORD ?? 'sentinela-dev-device',
};
export const otherSimDevice = 'sim-normal-01';
