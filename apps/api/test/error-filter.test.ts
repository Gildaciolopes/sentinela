import { HttpException, NotFoundException } from '@nestjs/common';
import { ApiErrorSchema } from '@sentinela/schemas';
import { describe, expect, it } from 'vitest';
import { z, ZodError } from 'zod';
import { toErrorBody } from '../src/common/api-exception.filter.js';
import {
  ApiError,
  conflict,
  forbidden,
  notFound,
  unauthenticated,
  validation,
} from '../src/common/api-error.js';
import { parse } from '../src/common/parse.js';
import { TenantScopeError } from '../src/db/tenant-scope.js';

const logs: string[] = [];
const log = (m: string) => void logs.push(m);

describe('toErrorBody', () => {
  it('maps every contract code to its status', () => {
    expect(toErrorBody(unauthenticated(), log)).toMatchObject({
      statusCode: 401,
      code: 'UNAUTHENTICATED',
    });
    expect(toErrorBody(forbidden(), log)).toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
    expect(toErrorBody(new ApiError('TENANT_INACTIVE', 'x'), log)).toMatchObject({
      statusCode: 403,
      code: 'TENANT_INACTIVE',
    });
    expect(toErrorBody(notFound(), log)).toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
    expect(toErrorBody(conflict('dup'), log)).toMatchObject({ statusCode: 409, code: 'CONFLICT' });
    expect(toErrorBody(validation('bad'), log)).toMatchObject({
      statusCode: 422,
      code: 'VALIDATION',
    });
  });

  it('bodies match the shared ApiError schema', () => {
    for (const e of [unauthenticated(), forbidden(), notFound(), conflict('c'), validation('v')]) {
      expect(ApiErrorSchema.safeParse(toErrorBody(e, log)).success).toBe(true);
    }
  });

  it('zod errors become 422 VALIDATION without echoing values', () => {
    const result = z.object({ email: z.email() }).safeParse({ email: 'secret-value' });
    const body = toErrorBody(result.error, log);
    expect(body).toMatchObject({ statusCode: 422, code: 'VALIDATION' });
    expect(body.message).toContain('email');
    expect(body.message).not.toContain('secret-value');
  });

  it('parse() throws a 422 ApiError', () => {
    expect(() => parse(z.object({ a: z.string() }), { a: 1 })).toThrow(ApiError);
    expect(toErrorBody(new ZodError([]), log).statusCode).toBe(422);
  });

  it('a tenant scope violation is a logged 500, never data', () => {
    logs.length = 0;
    const body = toErrorBody(
      new TenantScopeError('Site', 'findMany', 'where has no tenantId condition'),
      log,
    );
    expect(body).toEqual({ statusCode: 500, code: 'INTERNAL', message: 'Internal server error' });
    expect(logs.join()).toContain('tenant scope violation');
  });

  it('framework 404 and 4xx are normalised', () => {
    expect(toErrorBody(new NotFoundException('Cannot GET /x'), log)).toEqual({
      statusCode: 404,
      code: 'NOT_FOUND',
      message: 'Not found',
    });
    // malformed JSON from the body parser
    expect(toErrorBody(new HttpException('Unexpected token', 400), log)).toMatchObject({
      statusCode: 422,
      code: 'VALIDATION',
    });
  });

  it('a Prisma unique violation is a 409', () => {
    expect(toErrorBody(Object.assign(new Error('x'), { code: 'P2002' }), log)).toMatchObject({
      statusCode: 409,
      code: 'CONFLICT',
    });
  });

  it('unknown errors are a generic logged 500', () => {
    logs.length = 0;
    const body = toErrorBody(new Error('connection string postgres://u:p@h'), log);
    expect(body.message).toBe('Internal server error');
    expect(JSON.stringify(body)).not.toContain('postgres://');
    expect(logs.length).toBe(1);
  });
});
