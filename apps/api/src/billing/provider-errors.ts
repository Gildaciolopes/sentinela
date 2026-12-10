import { HttpException, Logger } from '@nestjs/common';
import { validation } from '../common/api-error.js';
import { ProviderError } from './provider.js';

const logger = new Logger('PaymentProvider');

/**
 * What the caller of a gateway call sees when it fails. A gateway refusing the data (400 or 422) is a validation problem the user can fix; everything else is a 502 with a
 * generic message. Only the call and status are logged.
 */
export function toHttpError(error: unknown): unknown {
  if (!(error instanceof ProviderError)) return error;
  logger.warn(error.message); // never the gateway's descriptions: they may echo personal data
  if (error.status === 400 || error.status === 422) {
    return validation(error.descriptions[0] ?? 'The payment provider refused the data', [
      { path: 'customer', message: error.descriptions[0] ?? 'refused' },
    ]);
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
