import { Logger } from '@nestjs/common';
import type { z } from 'zod';
import { summarize } from './parse.js';

const logger = new Logger('ResponseRows');

/**
 * Validates list rows one by one against their response schema: a row that fails is skipped and
 * logged (issue paths only, never values) instead of failing the whole list. One bad stored row
 * must not take a dashboard list down.
 */
export function parseRows<S extends z.ZodType>(
  schema: S,
  rows: readonly unknown[],
  what: string,
): z.output<S>[] {
  const out: z.output<S>[] = [];
  for (const row of rows) {
    const result = schema.safeParse(row);
    if (result.success) out.push(result.data);
    else logger.error(`skipped an invalid ${what} row: ${summarize(result.error)}`);
  }
  return out;
}
