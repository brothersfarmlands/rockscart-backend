import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, Roles, badRequest, conflict, idParam, notFound, parse } from '../common/http';
import { Db, isUniqueViolation } from '../db';
import { setClause, writeAudit } from './admin.controller';

const name = z.string().trim().min(1).max(80);
const sectorBody = z.strictObject({ name, sortOrder: z.number().int().min(-1000).max(100_000).optional() });
const sectorPatch = sectorBody.extend({ active: z.boolean() }).partial();
const societyBody = z.strictObject({ name });
const societyPatch = z.strictObject({ name, active: z.boolean() }).partial();

/** Super Admin: the sectors and societies we deliver to. Switched off, never deleted, because saved addresses point to them. */
@Controller('v1/admin/delivery-areas')
@Roles('super_admin')
export class AreasController {
  constructor(private readonly db: Db) {}

  @Get()
  async list() {
    return (await this.db.query(
      `SELECT s.id, s.name, s.sort_order AS "sortOrder", s.active,
              COALESCE((SELECT json_agg(json_build_object('id', y.id, 'name', y.name, 'active', y.active) ORDER BY lower(y.name)) FROM delivery_societies y WHERE y.sector_id=s.id), '[]') AS societies
         FROM delivery_sectors s ORDER BY s.sort_order, s.name`)).rows;
  }

  /** Customers who live outside the list, newest first, and how many are waiting in each place. */
  @Get('requests')
  async requests(@Query() query: unknown) {
    const f = parse(z.object({
      done: z.enum(['true', 'false']).default('false'), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0),
    }), query);
    const places = (await this.db.query(
      `SELECT min(sector) AS sector, min(city) AS city, count(*)::int AS customers FROM delivery_area_requests
        WHERE done_at IS NULL GROUP BY lower(sector), lower(city) ORDER BY count(*) DESC, min(sector) LIMIT 50`)).rows;
    const items = (await this.db.query(
      `SELECT r.id, r.account_id AS "customerId", a.display_name AS name, a.phone_e164 AS phone, a.email, r.sector, r.society, r.city,
              r.requested_at AS "requestedAt", r.done_at AS "doneAt"
         FROM delivery_area_requests r JOIN accounts a ON a.id=r.account_id
        WHERE (r.done_at IS NOT NULL) = $1 ORDER BY r.requested_at DESC, r.id LIMIT $2 OFFSET $3`, [f.done === 'true', f.limit, f.offset])).rows;
    return { places, items };
  }

  @Patch('requests/:id')
  async patchRequest(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const { done } = parse(z.strictObject({ done: z.boolean() }), body);
    const r = await this.db.query(`UPDATE delivery_area_requests SET done_at = CASE WHEN $2 THEN COALESCE(done_at, now()) END WHERE id=$1`, [idParam(id), done]);
    if (r.rowCount === 0) throw notFound('Not found.');
    await writeAudit(this.db, a, 'area_request.update', 'area_request', id, { done });
    return { id, done };
  }

  @Post('sectors')
  async addSector(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(sectorBody, body);
    // "Sector 90" lines up after "Sector 89" by its number.
    const order = b.sortOrder ?? Number(/\d+/.exec(b.name)?.[0]?.slice(0, 5) ?? 1000);
    return this.unique('This sector is already on the list.', async () => {
      const s = (await this.db.one<{ id: string }>(`INSERT INTO delivery_sectors(name, sort_order) VALUES ($1,$2) RETURNING id`, [b.name, order]))!;
      await writeAudit(this.db, a, 'delivery_sector.create', 'delivery_sector', s.id, b);
      return s;
    });
  }

  @Patch('sectors/:id')
  async patchSector(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(sectorPatch, body);
    const { sets, values } = setClause({ name: ['name', b.name], sort: ['sort_order', b.sortOrder], active: ['active', b.active] }, 2);
    return this.patch(a, 'delivery_sector', 'delivery_sectors', id, sets, values, b);
  }

  @Post('sectors/:id/societies')
  async addSociety(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(societyBody, body);
    return this.unique('This society is already in the sector.', async () => {
      const s = await this.db.one<{ id: string }>(`INSERT INTO delivery_societies(sector_id, name) SELECT id, $2 FROM delivery_sectors WHERE id=$1 RETURNING id`, [idParam(id), b.name]);
      if (!s) throw notFound('Sector not found.');
      await writeAudit(this.db, a, 'delivery_society.create', 'delivery_society', s.id, { ...b, sectorId: id });
      return s;
    });
  }

  @Patch('societies/:id')
  async patchSociety(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(societyPatch, body);
    const { sets, values } = setClause({ name: ['name', b.name], active: ['active', b.active] }, 2);
    return this.patch(a, 'delivery_society', 'delivery_societies', id, sets, values, b);
  }

  private patch(a: Actor, entity: string, table: 'delivery_sectors' | 'delivery_societies', id: string, sets: string[], values: unknown[], changes: Record<string, unknown>) {
    if (sets.length === 0) throw badRequest('invalid_input', 'Nothing to change.');
    return this.unique('This name is already on the list.', async () => {
      const r = await this.db.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id=$1`, [idParam(id), ...values]);
      if (r.rowCount === 0) throw notFound('Not found.');
      await writeAudit(this.db, a, `${entity}.update`, entity, id, changes);
      return { id, updated: true };
    });
  }

  private async unique<T>(message: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('name_exists', message);
      throw e;
    }
  }
}
