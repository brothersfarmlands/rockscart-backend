import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, Roles, idParam, parse, uuid } from '../common/http';
import { Db } from '../db';
import { OrdersService } from '../orders/orders.service';
import { writeAudit } from './admin.controller';
import { OrderAlertsService } from './alerts';

/** Packer portal API: paid orders without any amount of money, packing them and choosing the rider. Nothing else. */
@Controller('v1/packer')
@Roles('packer')
export class PackerController {
  constructor(private readonly db: Db, private readonly orders: OrdersService, private readonly alerts: OrderAlertsService) {}

  private one(a: Actor, id: string) {
    return this.orders.getOne({ view: 'packer', orderId: idParam(id), actorId: a.id });
  }

  @Get('orders')
  list(@CurrentActor() a: Actor, @Query() query: unknown) {
    const f = parse(z.strictObject({
      status: z.enum(['placed', 'packed', 'out_for_delivery', 'delivered', 'cancelled']).default('placed'),
      limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).default(0),
    }), query);
    return this.orders.list({ view: 'packer', actorId: a.id, ...f });
  }

  @Get('orders/:id')
  order(@CurrentActor() a: Actor, @Param('id') id: string) {
    return this.one(a, id);
  }

  @Get('riders')
  async riders() {
    return (await this.db.query(
      `SELECT a.id, a.display_name AS name,
              (SELECT count(*)::int FROM rider_assignments ra JOIN orders o ON o.id=ra.order_id
                WHERE ra.rider_id=a.id AND ra.ended_at IS NULL AND o.status IN ('placed','packed','out_for_delivery')) AS "activeOrders"
         FROM accounts a JOIN account_roles r ON r.account_id=a.id WHERE r.role_code='rider' AND a.active ORDER BY a.display_name`)).rows;
  }

  @Post('orders/:id/pack') @HttpCode(200)
  async pack(@CurrentActor() a: Actor, @Param('id') id: string) {
    await this.orders.markPacked(idParam(id), a.id);
    return this.one(a, id);
  }

  @Post('orders/:id/assign') @HttpCode(200)
  async assign(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.strictObject({ riderId: uuid }), body);
    await this.orders.assignRider(idParam(id), b.riderId, { id: a.id, view: 'packer' });
    await writeAudit(this.db, a, 'order.assign_rider', 'order', id, b);
    return this.one(a, id);
  }

  @Post('orders/:id/remove-rider') @HttpCode(200)
  async removeRider(@CurrentActor() a: Actor, @Param('id') id: string) {
    const { rider } = (await this.one(a, id)) as { rider: { id: string } | null };
    await this.orders.removeRider(idParam(id), a.id);
    await writeAudit(this.db, a, 'order.remove_rider', 'order', id, { riderId: rider?.id ?? null });
    return this.one(a, id);
  }

  @Post('orders/:id/items/:itemId/unavailable') @HttpCode(200)
  async unavailable(@CurrentActor() a: Actor, @Param('id') id: string, @Param('itemId') itemId: string) {
    await this.one(a, id); // only orders a packer can see
    return this.alerts.itemUnavailable(id, idParam(itemId), a.id);
  }

  @Post('orders/:id/no-rider') @HttpCode(200)
  async noRider(@CurrentActor() a: Actor, @Param('id') id: string) {
    await this.one(a, id);
    return this.alerts.noRider(id, a.id);
  }
}
