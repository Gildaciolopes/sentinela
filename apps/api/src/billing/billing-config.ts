import { z } from 'zod';

export const ASAAS_SANDBOX_URL = 'https://api-sandbox.asaas.com/v3';
const SANDBOX_HOSTS: ReadonlySet<string> = new Set(['api-sandbox.asaas.com']);

const blankToUndefined = (v: unknown): unknown => (v === '' ? undefined : v);

/** The environment variables of the payment provider. Values are never echoed in errors. */
const BillingEnvSchema = z.object({
  /** `fake` (default) or `asaas`. A key alone never selects `asaas`: it must be asked for. */
  BILLING_PROVIDER: z.preprocess(blankToUndefined, z.enum(['fake', 'asaas']).optional()),
  ASAAS_API_KEY: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  ASAAS_BASE_URL: z.preprocess(blankToUndefined, z.url().default(ASAAS_SANDBOX_URL)),
  /** Compared with the `asaas-access-token` header of every webhook. */
  ASAAS_WEBHOOK_TOKEN: z.preprocess(blankToUndefined, z.string().min(16).max(256).optional()),
  /** Real money: a non-sandbox base URL is refused unless this is exactly `true`. */
  ASAAS_ALLOW_PRODUCTION: z.preprocess(blankToUndefined, z.enum(['true', 'false']).optional()),
  NODE_ENV: z.string().optional(),
});

export interface BillingConfig {
  readonly provider: 'fake' | 'asaas';
  /** Only with provider `asaas`. Never logged. */
  readonly asaasApiKey?: string;
  /** No trailing slash. */
  readonly asaasBaseUrl: string;
  /** Unset: every webhook is refused (fail closed). */
  readonly webhookToken?: string;
  readonly production: boolean;
}

export function isSandboxUrl(url: string): boolean {
  try {
    return SANDBOX_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Reads the billing variables and refuses unsafe combinations, naming the variable and never its
 * value:
 * - `asaas` needs ASAAS_API_KEY and ASAAS_WEBHOOK_TOKEN, and refuses a placeholder token (one
 *   containing `dev-only` or `insecure`) in every environment, the sandbox included;
 * - the fake provider is refused in production (it would "charge" nobody);
 * - a base URL other than the Asaas sandbox needs ASAAS_ALLOW_PRODUCTION=true, and must be https.
 */
export function loadBillingConfig(env: NodeJS.ProcessEnv): BillingConfig {
  const parsed = BillingEnvSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const d = parsed.data;
  const provider = d.BILLING_PROVIDER ?? 'fake';
  const production = d.NODE_ENV === 'production';
  const baseUrl = d.ASAAS_BASE_URL.replace(/\/+$/, '');
  const problems: string[] = [];

  if (provider === 'asaas') {
    if (!d.ASAAS_API_KEY) problems.push('ASAAS_API_KEY: required when BILLING_PROVIDER is asaas');
    if (!d.ASAAS_WEBHOOK_TOKEN) {
      problems.push('ASAAS_WEBHOOK_TOKEN: required when BILLING_PROVIDER is asaas');
    }
    if (d.ASAAS_WEBHOOK_TOKEN && /dev-only|insecure/i.test(d.ASAAS_WEBHOOK_TOKEN)) {
      problems.push('ASAAS_WEBHOOK_TOKEN: looks like a development placeholder');
    }
    if (!isSandboxUrl(baseUrl)) {
      if (d.ASAAS_ALLOW_PRODUCTION !== 'true') {
        problems.push(
          'ASAAS_BASE_URL: not the Asaas sandbox; real charges need ASAAS_ALLOW_PRODUCTION=true',
        );
      }
      if (!baseUrl.startsWith('https://')) problems.push('ASAAS_BASE_URL: must be https');
    }
  }
  if (production) {
    if (provider === 'fake') {
      problems.push('BILLING_PROVIDER: the fake provider is refused in production');
    }
  }
  if (problems.length > 0) throw new Error(`Invalid configuration: ${problems.join('; ')}`);

  return {
    provider,
    asaasBaseUrl: baseUrl,
    production,
    ...(d.ASAAS_API_KEY ? { asaasApiKey: d.ASAAS_API_KEY } : {}),
    ...(d.ASAAS_WEBHOOK_TOKEN ? { webhookToken: d.ASAAS_WEBHOOK_TOKEN } : {}),
  };
}
