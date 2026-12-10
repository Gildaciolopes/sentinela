import { HttpException, Logger } from '@nestjs/common';
import { validation } from '../common/api-error.js';
import { ProviderError } from './provider.js';

const logger = new Logger('PaymentProvider');

const MAX_USER_MESSAGE = 200;
const FALLBACK = 'The payment provider refused the data';

/**
 * A gateway message shown to a user: URLs removed, long digit runs (CPF/CNPJ, card or account
 * numbers, also when written with dots, dashes or spaces) replaced, capped at 200 characters.
 */
export function sanitizeProviderMessage(message: string | undefined): string {
  const cleaned = (message ?? '')
    .replace(/(?:https?:\/\/|www\.)\S+/gi, '')
    .replace(/\d[\d.\-/ ]*\d/g, (run) => (run.replace(/\D/g, '').length >= 8 ? '' : run))
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || FALLBACK).slice(0, MAX_USER_MESSAGE);
}

/**
 * What the caller of a gateway call sees when it fails. A gateway refusing the data (400 or 422) is a validation problem the user can fix; everything else is a 502 with a
 * generic message. Only the call and status are logged.
 */
export function toHttpError(error: unknown): unknown {
  if (!(error instanceof ProviderError)) return error;
  logger.warn(error.message); // never the gateway's descriptions: they may echo personal data
  if (error.status === 400 || error.status === 422) {
    const message = sanitizeProviderMessage(error.descriptions[0]);
    return validation(message, [{ path: 'customer', message }]);
  }
  return new HttpException(
    {
      statusCode: 502,
      code: 'INTERNAL',
      message: 'The payment provider is unavailable, try again later',
    },
    502,
  );
}

/** Runs a gateway call and converts its failure with {@link toHttpError}. */
export async function viaProvider<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw toHttpError(error);
  }
}
