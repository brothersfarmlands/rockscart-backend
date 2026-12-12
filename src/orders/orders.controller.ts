import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, Roles, badRequest, idParam, parse, uuid } from '../common/http';
import { OrdersService } from './orders.service';

const items = z.array(z.strictObject({ variantId: uuid, quantity: z.number().int().min(1).max(50) })).min(1).max(60);
const method = z.enum(['cod', 'upi', 'card']);
const coupon = z.string().min(1).max(40).optional();
const quoteBody = z.strictObject({ items, couponCode: coupon, addToOrderId: uuid.optional() });
const placeBody = z.strictObject({ items, addressId: uuid, paymentMethod: method, couponCode: coupon });
const addBody = z.strictObject({ items, paymentMethod: method });
const listQuery = z.strictObject({
  status: z.enum(['placed', 'packed', 'out_for_delivery', 'delivered', 'cancelled']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30), offset: z.coerce.number().int().min(0).default(0),
});

/** Each checkout attempt carries its own key; repeating the same key never creates a second order. */
export function idempotencyKey(v: string | undefined): string {
  if (!v || !/^[A-Za-z0-9_\-:.]{8,100}$/.test(v)) throw badRequest('idempotency_key_required', 'Send an Idempotency-Key header (8–100 letters, digits, - _ : .).');
  return v;
}

@Controller('v1/orders')
@Roles('customer')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Post('quote') @HttpCode(200)
  quote(@CurrentActor() a: Actor, @Body() body: unknown) {
    return this.orders.quote(a.id, parse(quoteBody, body));
  }

  @Post()
  place(@CurrentActor() a: Actor, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    return this.orders.place(a.id, parse(placeBody, body), idempotencyKey(key));
  }

  @Get()
  list(@CurrentActor() a: Actor, @Query() query: unknown) {
    return this.orders.list({ view: 'customer', actorId: a.id, ...parse(listQuery, query) });
  }

  @Get(':id')
  one(@CurrentActor() a: Actor, @Param('id') id: string) {
    return this.orders.getOne({ view: 'customer', orderId: idParam(id), actorId: a.id });
  }

  @Post(':id/additions')
  add(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    return this.orders.addItems(a.id, idParam(id), parse(addBody, body), idempotencyKey(key));
  }

  @Post(':id/cancel') @HttpCode(200)
  async cancel(@CurrentActor() a: Actor, @Param('id') id: string) {
    await this.orders.cancel(idParam(id), { id: a.id, view: 'customer' });
    return this.orders.getOne({ view: 'customer', orderId: id, actorId: a.id });
  }
}
