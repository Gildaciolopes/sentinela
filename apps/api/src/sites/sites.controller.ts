import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  CreateSiteSchema,
  SiteDetailSchema,
  SiteListSchema,
  SiteSchema,
  UpdateSiteSchema,
  type Site,
  type SiteDetail,
} from '@sentinela/schemas';
import { type Actor, CurrentActor, RequirePermission } from '../auth/actor.js';
import { parse } from '../common/parse.js';
import { SitesService } from './sites.service.js';

@Controller('sites')
export class SitesController {
  constructor(@Inject(SitesService) private readonly sites: SitesService) {}

  @Get()
  @RequirePermission('site:read')
  async list(@CurrentActor() actor: Actor): Promise<{ sites: Site[] }> {
    return SiteListSchema.parse({ sites: await this.sites.list(actor) });
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('site:create')
  async create(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<Site> {
    return SiteSchema.parse(await this.sites.create(actor, parse(CreateSiteSchema, body)));
  }

  @Get(':id')
  @RequirePermission('site:read')
  async get(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<SiteDetail> {
    return SiteDetailSchema.parse(await this.sites.get(actor, id));
  }

  @Patch(':id')
  @RequirePermission('site:update')
  async update(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<Site> {
    return SiteSchema.parse(await this.sites.update(actor, id, parse(UpdateSiteSchema, body)));
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('site:delete')
  async remove(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<void> {
    await this.sites.remove(actor, id);
  }
}
