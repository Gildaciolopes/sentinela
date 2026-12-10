import { z } from 'zod';

const ConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  MQTT_URL: z.url(),
});

export interface Config {
  readonly port: number;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly mqttUrl: string;
}

/**
 * Reads and validates the environment. Throws a readable error that names the offending
 * variables but never echoes their values (they may carry credentials).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const { PORT, DATABASE_URL, REDIS_URL, MQTT_URL } = parsed.data;
  return { port: PORT, databaseUrl: DATABASE_URL, redisUrl: REDIS_URL, mqttUrl: MQTT_URL };
}

export const CONFIG = Symbol('CONFIG');
