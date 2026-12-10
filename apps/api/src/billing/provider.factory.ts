import type { FactoryProvider } from '@nestjs/common';
import { CONFIG } from '../config.js';
import { AsaasProvider } from './asaas.provider.js';
import type { BillingConfig } from './billing-config.js';
import { FakeProvider, RedisCallRecorder, type CallRecorder } from './fake.provider.js';
import { PAYMENT_PROVIDER, type PaymentProvider } from './provider.js';

export const CALL_RECORDER = Symbol('BILLING_CALL_RECORDER');

/**
 * The selection is explicit: `asaas` only with BILLING_PROVIDER=asaas AND a key (config refuses
 * the combination otherwise); every other case is the fake, which never contacts anyone.
 */
export function createPaymentProvider(
  config: BillingConfig,
  recorder?: CallRecorder,
): PaymentProvider {
  if (config.provider === 'asaas') {
    if (!config.asaasApiKey) throw new Error('ASAAS_API_KEY is required for the asaas provider');
    return new AsaasProvider({ baseUrl: config.asaasBaseUrl, apiKey: config.asaasApiKey });
  }
  return new FakeProvider(recorder);
}

/** Nest providers shared by the API and the worker (both read `billing` and `redisUrl` from CONFIG). */
export const paymentProviderProviders: FactoryProvider[] = [
  {
    provide: CALL_RECORDER,
    inject: [CONFIG],
    useFactory: (config: { redisUrl: string }): CallRecorder =>
      new RedisCallRecorder(config.redisUrl),
  },
  {
    provide: PAYMENT_PROVIDER,
    inject: [CONFIG, CALL_RECORDER],
    useFactory: (config: { billing: BillingConfig }, recorder: CallRecorder): PaymentProvider =>
      createPaymentProvider(config.billing, recorder),
  },
];
