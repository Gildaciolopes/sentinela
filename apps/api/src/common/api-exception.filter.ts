import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { ApiErrorIssue, ErrorCode } from '@sentinela/schemas';
import type { Response } from 'express';
import { ZodError } from 'zod';
import { TenantScopeError } from '../db/tenant-scope.js';
import { ApiError } from './api-error.js';
import { issuesOf, summarize } from './parse.js';

export interface ErrorBody {
  statusCode: number;
  code: ErrorCode | 'INTERNAL';
  message: string;
  /** VALIDATION only: which fields failed, without the submitted values. */
  issues?: ApiErrorIssue[];
}

const BY_STATUS: Record<number, ErrorCode> = {
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
};

/** Pure mapping so it can be unit-tested; `log` receives anything that must not reach the client. */
export function toErrorBody(
  exception: unknown,
  log: (message: string, stack?: string) => void,
): ErrorBody {
  if (exception instanceof ApiError) {
    return {
      statusCode: exception.getStatus(),
      code: exception.code,
      message: exception.message,
      ...(exception.issues ? { issues: exception.issues } : {}),
    };
  }
  if (exception instanceof ZodError) {
    return {
      statusCode: 422,
      code: 'VALIDATION',
      message: summarize(exception),
      issues: issuesOf(exception),
    };
  }
  if (exception instanceof TenantScopeError) {
    // A bug in our own query, never data for the client.
    log(`tenant scope violation: ${exception.message}`, exception.stack);
    return { statusCode: 500, code: 'INTERNAL', message: 'Internal server error' };
  }
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    // Malformed JSON and other body-parser failures are validation problems.
    const code = BY_STATUS[status] ?? (status >= 400 && status < 500 ? 'VALIDATION' : undefined);
    if (code) {
      return {
        statusCode: code === 'VALIDATION' ? 422 : status,
        code,
        message: status === 404 ? 'Not found' : exception.message,
      };
    }
  }
  // Prisma unique violation that slipped past an explicit check.
  if ((exception as { code?: unknown } | null)?.code === 'P2002') {
    return { statusCode: 409, code: 'CONFLICT', message: 'Already exists' };
  }
  log(
    `unhandled error: ${exception instanceof Error ? exception.message : String(exception)}`,
    exception instanceof Error ? exception.stack : undefined,
  );
  return { statusCode: 500, code: 'INTERNAL', message: 'Internal server error' };
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (exception instanceof HttpException && exception.getStatus() >= 500) {
      // Deliberate server-side statuses, e.g. the degraded /health body (503).
      res.status(exception.getStatus()).json(exception.getResponse());
      return;
    }
    const body = toErrorBody(exception, (m, stack) => this.logger.error(m, stack));
    res.status(body.statusCode).json(body);
  }
}
