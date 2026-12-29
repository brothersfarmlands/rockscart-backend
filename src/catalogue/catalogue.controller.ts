import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, OptionalAuth, Public, parse } from '../common/http';
import { Db } from '../db';
import { CatalogueService } from './catalogue.service';

const slug = z.string().regex(/^[a-z0-9-]{1,60}$/);
const listQuery = z.strictObject({
  category: slug.optional(), sub: slug.optional(), tag: slug.optional(),
  ids: z.string().max(4000).optional(), q: z.string().max(80).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200), offset: z.coerce.number().int().min(0).default(0),
});

@Controller('v1')
export class CatalogueController {
  constructor(private readonly catalogue: CatalogueService, private readonly db: Db) {}

  @Public() @Get('health')
  async health() {
    await this.db.query('SELECT 1');
    return { status: 'ok' };
  }

  @Public() @Get('config')
  config() {
    return this.catalogue.appConfig();
  }

  @Public() @Get('delivery-areas')
  deliveryAreas() {
    return this.catalogue.deliveryAreas();
  }

  @Public() @Get('categories')
  categories() {
    return this.catalogue.categories();
  }

  @Public() @Get('products')
  products(@Query() query: unknown) {
    const f = parse(listQuery, query);
    return this.catalogue.products({ ...f, ids: f.ids ? f.ids.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200) : undefined });
  }

  @Public() @Get('products/:idOrSlug')
  product(@Param('idOrSlug') idOrSlug: string) {
    return this.catalogue.product(parse(z.string().regex(/^[a-zA-Z0-9-]{1,60}$/), idOrSlug));
  }

  @Public() @Get('banners')
  banners(@Query() query: unknown) {
    return this.catalogue.banners(parse(z.strictObject({ placement: z.enum(['home', 'deals']).default('home') }), query).placement);
  }

  @Public() @Get('coupons')
  coupons() {
    return this.catalogue.coupons();
  }

  @Public() @Get('pages/:slug')
  page(@Param('slug') s: string) {
    return this.catalogue.page(parse(slug, s));
  }

  @OptionalAuth() @Post('chat') @HttpCode(200)
  chat(@Body() body: unknown, @CurrentActor() actor?: Actor) {
    const b = parse(z.strictObject({ message: z.string().max(500) }), body);
    return this.catalogue.chat(b.message, actor?.roles.includes('customer') ? actor.id : undefined);
  }
}
