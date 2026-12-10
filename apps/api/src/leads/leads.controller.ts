import { Body, Controller, Get, Header, HttpCode, Inject, Post, Query, Req } from '@nestjs/common';
import { LeadAcceptedSchema, LeadListSchema } from '@sentinela/schemas';
import type { Request } from 'express';
import { z } from 'zod';
import { type Actor, CurrentActor, Public, RequirePermission } from '../auth/actor.js';
import { parse } from '../common/parse.js';
import { leadsToCsv } from './lead-csv.js';
import { LeadsService } from './leads.service.js';
import { LeadsStore } from './leads.store.js';

const ListQuerySchema = z.object({
  kind: z.enum(['WAITLIST', 'CONTACT']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
const CsvQuerySchema = ListQuerySchema.pick({ kind: true });
const CSV_MAX_ROWS = 10_000;

/** The origin check (global guard) stays on these POSTs: only the web app's own pages may submit. */
@Controller('public')
export class PublicLeadsController {
  constructor(@Inject(LeadsService) private readonly leads: LeadsService) {}

  @Post('waitlist')
  @Public()
  @HttpCode(200)
  async waitlist(@Req() req: Request, @Body() body: unknown): Promise<{ ok: true }> {
    return LeadAcceptedSchema.parse(await this.leads.waitlist(req, body));
  }

  @Post('contact')
  @Public()
  @HttpCode(200)
  async contact(@Req() req: Request, @Body() body: unknown): Promise<{ ok: true }> {
    return LeadAcceptedSchema.parse(await this.leads.contact(req, body));
  }
}

@Controller('platform')
export class PlatformLeadsController {
  constructor(@Inject(LeadsStore) private readonly store: LeadsStore) {}

  @Get('leads')
  @RequirePermission('tenant:read')
  async list(@CurrentActor() actor: Actor, @Query() query: unknown) {
    const { kind, limit } = parse(ListQuerySchema, query);
    return LeadListSchema.parse({
      leads: await this.store.list(actor, {
        ...(kind ? { kind } : {}),
        limit,
        action: 'lead.list',
      }),
    });
  }

  @Get('leads.csv')
  @RequirePermission('tenant:read')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="leads.csv"')
  @Header('Cache-Control', 'no-store')
  async csv(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<string> {
    const { kind } = parse(CsvQuerySchema, query);
    const leads = await this.store.list(actor, {
      ...(kind ? { kind } : {}),
      limit: CSV_MAX_ROWS,
      action: 'lead.export',
    });
    return leadsToCsv(leads);
  }
}
