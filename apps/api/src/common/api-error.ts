import { HttpException } from '@nestjs/common';
import type { ErrorCode } from '@sentinela/schemas';

const STATUS: Record<ErrorCode, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  TENANT_INACTIVE: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  VALIDATION: 422,
  RATE_LIMITED: 429,
};

/** An error with a stable machine-readable code; the exception filter renders the contract body. */
export class ApiError extends HttpException {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super({ statusCode: STATUS[code], code, message }, STATUS[code]);
  }
}

export const unauthenticated = (message = 'Authentication required'): ApiError =>
  new ApiError('UNAUTHENTICATED', message);
export const forbidden = (message = 'Not allowed'): ApiError => new ApiError('FORBIDDEN', message);
export const notFound = (message = 'Not found'): ApiError => new ApiError('NOT_FOUND', message);
export const conflict = (message: string): ApiError => new ApiError('CONFLICT', message);
export const validation = (message: string): ApiError => new ApiError('VALIDATION', message);
export const rateLimited = (): ApiError =>
  new ApiError('RATE_LIMITED', 'Too many requests, try again later');

/** The invitation row is saved but the e-mail failed: 502, the caller can use the resend route. */
export const mailNotSent = (): HttpException =>
  new HttpException(
    {
      statusCode: 502,
      code: 'INTERNAL',
      message: 'Invitation saved, e-mail not sent; use resend',
    },
    502,
  );
