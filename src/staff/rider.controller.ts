import { Body, Controller, Get, HttpCode, Param, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { z } from 'zod';
import { Actor, CurrentActor, Roles, idParam, parse } from '../common/http';
import { OrdersService } from '../orders/orders.service';
import { sendFile } from '../storage/storage';

/** The uploaded file as held in memory by the upload handler. */
export interface Upload { buffer: Buffer; size: number }
export const PHOTO_UPLOAD = { limits: { fileSize: 8 * 1024 * 1024, files: 1 } };
export const deliverBody = z.strictObject({ note: z.string().trim().max(300).optional() });

/** Rider portal API: a rider sees and acts on only the orders currently assigned to them. */
@Controller('v1/rider/orders')
@Roles('rider')
export class RiderController {
  constructor(private readonly orders: OrdersService) {}

  @Get()
  list(@CurrentActor() a: Actor, @Query() query: unknown) {
    const f = parse(z.strictObject({
      status: z.enum(['active', 'delivered']).default('active'),
      limit: z.coerce.number().int().min(1).max(100).default(30), offset: z.coerce.number().int().min(0).default(0),
    }), query);
    return this.orders.list({ view: 'rider', actorId: a.id, ...f });
  }

  @Get(':id')
  one(@CurrentActor() a: Actor, @Param('id') id: string) {
    return this.orders.getOne({ view: 'rider', orderId: idParam(id), actorId: a.id });
  }

  @Post(':id/accept') @HttpCode(200)
  async accept(@CurrentActor() a: Actor, @Param('id') id: string) {
    await this.orders.accept(idParam(id), a.id);
    return this.orders.getOne({ view: 'rider', orderId: id, actorId: a.id });
  }

  @Post(':id/start') @HttpCode(200)
  async start(@CurrentActor() a: Actor, @Param('id') id: string) {
    await this.orders.markOutForDelivery(idParam(id), a.id);
    return this.orders.getOne({ view: 'rider', orderId: id, actorId: a.id });
  }

  @Post(':id/deliver') @HttpCode(200) @UseInterceptors(FileInterceptor('photo', PHOTO_UPLOAD))
  async deliver(@CurrentActor() a: Actor, @Param('id') id: string, @UploadedFile() photo: Upload | undefined, @Body() body: unknown) {
    await this.orders.deliver(idParam(id), { id: a.id, view: 'rider' }, photo?.buffer, parse(deliverBody, body).note);
    return this.orders.getOne({ view: 'rider', orderId: id, actorId: a.id });
  }

  @Get(':id/delivery-photo')
  async photo(@CurrentActor() a: Actor, @Param('id') id: string, @Res() res: Response) {
    const p = await this.orders.deliveryPhoto(idParam(id), { id: a.id, view: 'rider' });
    res.set({ 'content-type': p.mimeType, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
    sendFile(p.stream, res);
  }
}
