import { Controller, Get, Inject, Query, Res, StreamableFile } from '@nestjs/common';
import { TemperatureReportQuerySchema } from '@sentinela/schemas';
import type { Response } from 'express';
import { type Actor, CurrentActor, RequirePermission } from '../auth/actor.js';
import { parse } from '../common/parse.js';
import { ReportsService } from './reports.service.js';

@Controller('reports')
export class ReportsController {
  constructor(@Inject(ReportsService) private readonly reports: ReportsService) {}

  /** The temperature log as a PDF download. The file name is ASCII, so the header needs no encoding. */
  @Get('temperature.pdf')
  @RequirePermission('report:read')
  async temperature(
    @CurrentActor() actor: Actor,
    @Query() query: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { pdf, filename } = await this.reports.temperature(
      actor,
      parse(TemperatureReportQuerySchema, query),
    );
    res.setHeader('Cache-Control', 'no-store');
    return new StreamableFile(pdf, {
      type: 'application/pdf',
      disposition: `attachment; filename="${filename}"`,
      length: pdf.length,
    });
  }
}
