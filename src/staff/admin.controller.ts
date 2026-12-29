import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Patch, Post, Put, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuthService, hashPassword } from '../auth/auth.service';
import { CatalogueService } from '../catalogue/catalogue.service';
import { Actor, CurrentActor, Roles, badRequest, conflict, idParam, normalisePhone, notFound, parse, phoneSchema, uuid } from '../common/http';
import { CONFIG, Config } from '../config';
import { Db, Queryable, isUniqueViolation } from '../db';
import { idempotencyKey } from '../orders/orders.controller';
import { OrdersService } from '../orders/orders.service';
import { syncStockAlerts } from '../orders/stock';
import { RazorpayService } from '../payments/razorpay';
import { STORAGE, Storage, sendFile, sniffImage, sniffVideo } from '../storage/storage';
import { OrderAlertsService } from './alerts';
import { PHOTO_UPLOAD, Upload, deliverBody } from './rider.controller';

const text = (max: number) => z.string().trim().min(1).max(max);
const paise = z.number().int().min(0).max(100_000_00);
const page = { limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) };
const slug = z.string().regex(/^[a-z0-9-]{1,60}$/);
const when = z.string().datetime({ offset: true }).nullable().optional();
const password = z.string().min(10).max(200);

const riderBody = z.strictObject({ name: text(80), email: z.string().email().max(200), phone: phoneSchema.optional(), password });
const charges = z.array(z.strictObject({ name: text(40), amountPaise: paise })).max(10);
const accountPatch = z.strictObject({ active: z.boolean().optional(), password: password.optional(), name: text(80).optional() });
/** The first picture of product p, as its storage key. */
const PRODUCT_IMAGE = `(SELECT m.storage_key FROM product_images pi JOIN media_assets m ON m.id=pi.media_id WHERE pi.product_id=p.id ORDER BY pi.sort_order LIMIT 1) AS image`;
/** When today and this month began in the shop's time zone, $1. */
const SINCE = `(SELECT date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1 AS today, date_trunc('month', now() AT TIME ZONE $1) AT TIME ZONE $1 AS month)`;
const variantBody = z.strictObject({ label: text(60), stockUsage: z.number().int().min(1), pricePaise: paise, mrpPaise: paise, sortOrder: z.number().int().optional() });
const productBody = z.strictObject({
  slug, name: text(120), localName: z.string().trim().max(120).default(''), categorySlug: slug, subcategorySlug: slug,
  description: z.string().max(2000).default(''), origin: z.string().max(120).default(''), shelfLife: z.string().max(60).default(''),
  keywords: z.array(text(60)).max(40).default([]), tags: z.array(slug).max(10).default([]), rating: z.number().min(0).max(5).default(0),
  stockUnit: z.enum(['g', 'ml', 'piece']), lowStockLimit: z.number().int().min(0).default(0), openingStock: z.number().int().min(0).default(0),
  imageIds: z.array(uuid).max(8).default([]), varietyGroup: z.string().trim().max(80).nullable().optional(), variants: z.array(variantBody).min(1).max(12),
});
const productPatch = z.strictObject({
  name: text(120).optional(), localName: z.string().trim().max(120).optional(), description: z.string().max(2000).optional(),
  origin: z.string().max(120).optional(), shelfLife: z.string().max(60).optional(), keywords: z.array(text(60)).max(40).optional(),
  tags: z.array(slug).max(10).optional(), rating: z.number().min(0).max(5).optional(), active: z.boolean().optional(),
  lowStockLimit: z.number().int().min(0).optional(), sortOrder: z.number().int().optional(), imageIds: z.array(uuid).max(8).optional(),
  // Move the product to another category / sub-category (send both), or change its "More types of…" group (null removes it).
  categorySlug: slug.optional(), subcategorySlug: slug.optional(), varietyGroup: z.string().trim().min(1).max(80).nullable().optional(),
});
const variantPatch = z.strictObject({ label: text(60).optional(), pricePaise: paise.optional(), mrpPaise: paise.optional(), active: z.boolean().optional(), sortOrder: z.number().int().optional() });
const couponBody = z.strictObject({
  code: z.string().regex(/^[A-Z0-9]{3,20}$/), title: text(80), description: z.string().max(200).default(''), kind: z.enum(['flat', 'percent']),
  value: z.number().int().min(1), minOrderPaise: paise, maxDiscountPaise: paise.min(1).nullable().optional(), firstOrderOnly: z.boolean().default(false),
  perCustomerLimit: z.number().int().min(1).nullable().optional(), totalLimit: z.number().int().min(1).nullable().optional(),
  startsAt: when, endsAt: when, active: z.boolean().default(true),
});
const bannerBody = z.strictObject({
  label: z.string().max(40).default(''), title: text(120), subtitle: z.string().max(160).default(''), cta: z.string().max(40).default(''),
  imageId: uuid, videoId: uuid.nullable().optional(), categorySlug: slug.nullable().optional(), placement: z.enum(['home', 'deals', 'both']).default('both'),
  tone: z.enum(['brand', 'sun', 'leaf']), sortOrder: z.number().int().default(0), active: z.boolean().default(true), startsAt: when, endsAt: when,
});
const policyBody = z.strictObject({ deliveryFeePaise: paise, freeDeliveryMinPaise: paise, addItemsWindowMinutes: z.number().int().min(1).max(240), handlingFeePaise: paise.default(0), extraCharges: charges.default([]) });

/** Builds "col = $n" pairs for the fields actually sent, from a fixed column map (never from client-supplied names). */
export function setClause(map: Record<string, [string, unknown]>, start: number) {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [col, value] of Object.values(map)) {
    if (value === undefined) continue;
    values.push(value);
    sets.push(`${col} = $${start + values.length - 1}`);
  }
  return { sets, values };
}

/** Every change made from the portal is recorded: who, what and when. Passwords and tokens are never written here. */
export function writeAudit(q: Queryable, actor: Actor, action: string, entityType: string, entityId: string | null, changes: Record<string, unknown> = {}) {
  const { password: _p, ...safe } = changes as { password?: unknown };
  return q.query(`INSERT INTO audit_logs(actor_id, action, entity_type, entity_id, safe_changes) VALUES ($1,$2,$3,$4,$5)`, [actor.id, action, entityType, entityId, JSON.stringify(safe)]);
}

/** Super Admin API. Every handler requires the super_admin role, read from the database on each request. */
@Controller('v1/admin')
@Roles('super_admin')
export class AdminController {
  constructor(private readonly db: Db, private readonly orders: OrdersService, private readonly catalogue: CatalogueService,
    private readonly razorpay: RazorpayService, private readonly alerts: OrderAlertsService,
    @Inject(STORAGE) private readonly storage: Storage, @Inject(CONFIG) private readonly config: Config) {}

  private audit(q: Queryable, actor: Actor, action: string, entityType: string, entityId: string | null, changes: Record<string, unknown> = {}) {
    return writeAudit(q, actor, action, entityType, entityId, changes);
  }

  // ----- overview -----
  @Get('summary')
  async summary() {
    const o = await this.db.one(
      `SELECT count(*) FILTER (WHERE status='placed')::int AS placed, count(*) FILTER (WHERE status='packed')::int AS packed,
              count(*) FILTER (WHERE status='out_for_delivery')::int AS "outForDelivery",
              count(*) FILTER (WHERE status='delivered' AND delivered_at >= (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1))::int AS "deliveredToday",
              COALESCE(sum(total_paise) FILTER (WHERE status='delivered' AND delivered_at >= (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1)), 0)::bigint AS "salesTodayPaise"
         FROM orders`, [this.config.timezone]);
    const s = await this.db.one(
      `SELECT (SELECT count(*)::int FROM low_stock_alerts WHERE resolved_at IS NULL) AS "openLowStockAlerts",
              (SELECT count(*)::int FROM refunds WHERE status='pending') AS "pendingRefunds",
              (SELECT count(*)::int FROM order_alerts WHERE resolved_at IS NULL) AS "openOrderAlerts",
              -- The app reports in once a minute while it is open.
              (SELECT count(*)::int FROM accounts a WHERE a.active AND a.last_seen_at > now() - interval '2 minutes'
                  AND EXISTS (SELECT 1 FROM account_roles r WHERE r.account_id=a.id AND r.role_code='customer')) AS "customersLive"`);
    return { orders: o, ...s };
  }

  // ----- orders -----
  @Get('orders')
  listOrders(@CurrentActor() a: Actor, @Query() query: unknown) {
    const f = parse(z.strictObject({ status: z.enum(['placed', 'packed', 'out_for_delivery', 'delivered', 'cancelled']).optional(), ...page }), query);
    return this.orders.list({ view: 'admin', actorId: a.id, ...f });
  }
  private order = (a: Actor, id: string) => this.orders.getOne({ view: 'admin', orderId: id, actorId: a.id });

  @Get('orders/:id')
  getOrder(@CurrentActor() a: Actor, @Param('id') id: string) {
    return this.order(a, idParam(id));
  }

  @Post('orders/:id/assign') @HttpCode(200)
  async assign(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.strictObject({ riderId: uuid }), body);
    await this.orders.assignRider(idParam(id), b.riderId, { id: a.id, view: 'admin' });
    await this.audit(this.db, a, 'order.assign_rider', 'order', id, b);
    return this.order(a, id);
  }

  @Post('orders/:id/pack') @HttpCode(200)
  async pack(@CurrentActor() a: Actor, @Param('id') id: string) {
    await this.orders.markPacked(idParam(id), a.id);
    return this.order(a, id);
  }

  @Post('orders/:id/deliver') @HttpCode(200) @UseInterceptors(FileInterceptor('photo', PHOTO_UPLOAD))
  async deliver(@CurrentActor() a: Actor, @Param('id') id: string, @UploadedFile() photo: Upload | undefined, @Body() body: unknown) {
    await this.orders.deliver(idParam(id), { id: a.id, view: 'admin' }, photo?.buffer, parse(deliverBody, body).note);
    return this.order(a, id);
  }

  @Post('orders/:id/cancel') @HttpCode(200)
  async cancel(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.strictObject({ note: z.string().trim().max(300).optional(), deductions: charges.default([]) }), body);
    await this.orders.cancel(idParam(id), { id: a.id, view: 'admin' }, b);
    await this.audit(this.db, a, 'order.cancel', 'order', id, b);
    // The order is cancelled either way; a refund Razorpay did not take now stays on the Refunds page to send again.
    const pending = (await this.db.query<{ id: string }>(`SELECT r.id FROM refunds r JOIN payments p ON p.id=r.payment_id WHERE p.order_id=$1 AND r.status='pending'`, [id])).rows;
    for (const r of pending) await this.razorpay.sendRefund(r.id).catch(() => undefined);
    return this.order(a, id);
  }

  @Get('orders/:id/delivery-photo')
  async photo(@CurrentActor() a: Actor, @Param('id') id: string, @Res() res: Response) {
    const p = await this.orders.deliveryPhoto(idParam(id), { id: a.id, view: 'admin' });
    res.set({ 'content-type': p.mimeType, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
    sendFile(p.stream, res);
  }

  // ----- alerts from packers and the 10-minute rider timer -----
  @Get('order-alerts')
  orderAlerts() {
    return this.alerts.open();
  }

  @Post('order-alerts/:id/resolve') @HttpCode(204)
  async resolveAlert(@CurrentActor() a: Actor, @Param('id') id: string) {
    await this.alerts.resolve(idParam(id), a.id);
  }

  // ----- riders, packers, staff and customers -----
  /** One staff member with the orders they finished: packed by a packer, delivered by a rider. $1 is the time zone. */
  private readonly STAFF = `
    SELECT a.id, a.display_name AS name, a.email, a.phone_e164 AS phone, a.active, a.created_at AS "joinedAt",
           (SELECT array_agg(r.role_code ORDER BY r.role_code) FROM account_roles r WHERE r.account_id=a.id) AS roles,
           (SELECT count(*)::int FROM rider_assignments ra JOIN orders o ON o.id=ra.order_id
             WHERE ra.rider_id=a.id AND ra.ended_at IS NULL AND o.status IN ('placed','packed','out_for_delivery')) AS "activeOrders",
           p.packed, d.delivered
      FROM accounts a
      CROSS JOIN LATERAL (SELECT json_build_object('today', count(*) FILTER (WHERE h.changed_at >= t.today), 'month', count(*) FILTER (WHERE h.changed_at >= t.month),
                                 'total', count(*), 'reachedCustomer', count(*) FILTER (WHERE o.status='delivered')) AS packed
                            FROM order_status_history h JOIN orders o ON o.id=h.order_id, ${SINCE} t WHERE h.changed_by=a.id AND h.to_status='packed') p
      CROSS JOIN LATERAL (SELECT json_build_object('today', count(*) FILTER (WHERE dp.delivered_at >= t.today), 'month', count(*) FILTER (WHERE dp.delivered_at >= t.month),
                                 'total', count(*)) AS delivered
                            FROM delivery_proofs dp, ${SINCE} t WHERE dp.rider_id=a.id) d
     WHERE EXISTS (SELECT 1 FROM account_roles r WHERE r.account_id=a.id AND r.role_code IN ('super_admin','rider','packer'))`;

  @Get('staff')
  async staff() {
    return (await this.db.query(`${this.STAFF} ORDER BY a.display_name`, [this.config.timezone])).rows;
  }

  @Get('staff/:id')
  async staffMember(@Param('id') id: string) {
    const person = await this.db.one(`${this.STAFF} AND a.id=$2`, [this.config.timezone, idParam(id)]);
    if (!person) throw notFound('Staff member not found.');
    // The orders they finished and, for a rider, the ones they hold now; newest first.
    const orders = (await this.db.query(
      `SELECT o.id, o.order_number::text AS number, o.status, w.at FROM (
         SELECT h.order_id, h.changed_at AS at FROM order_status_history h WHERE h.changed_by=$1 AND h.to_status='packed'
           AND EXISTS (SELECT 1 FROM account_roles r WHERE r.account_id=$1 AND r.role_code='packer')
         UNION ALL
         SELECT ra.order_id, COALESCE(dp.delivered_at, ra.assigned_at) FROM rider_assignments ra
           LEFT JOIN delivery_proofs dp ON dp.assignment_id=ra.id WHERE ra.rider_id=$1 AND ra.ended_at IS NULL
       ) w JOIN orders o ON o.id=w.order_id WHERE o.status <> 'cancelled' ORDER BY w.at DESC LIMIT 50`, [id])).rows;
    return { ...person, orders };
  }

  @Post('riders')
  createRider(@CurrentActor() a: Actor, @Body() body: unknown) {
    return this.createStaff(a, 'rider', body);
  }

  @Post('packers')
  createPacker(@CurrentActor() a: Actor, @Body() body: unknown) {
    return this.createStaff(a, 'packer', body);
  }

  private async createStaff(a: Actor, role: 'rider' | 'packer', body: unknown) {
    const b = parse(riderBody, body);
    const hash = await hashPassword(b.password);
    try {
      return await this.db.tx(async (tx) => {
        const acc = (await tx.query<{ id: string }>(
          `INSERT INTO accounts(email, phone_e164, display_name, password_hash) VALUES ($1,$2,$3,$4) RETURNING id`,
          [b.email.toLowerCase(), b.phone ? normalisePhone(b.phone) : null, b.name, hash])).rows[0]!;
        // Only the rider or packer role can ever be granted here; Super Admins are created from the server command line.
        await tx.query(`INSERT INTO account_roles(account_id, role_code, granted_by) VALUES ($1,$3,$2)`, [acc.id, a.id, role]);
        await this.audit(tx, a, `${role}.create`, 'account', acc.id, { email: b.email.toLowerCase(), name: b.name });
        return { id: acc.id, name: b.name, email: b.email.toLowerCase(), roles: [role], active: true };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('account_exists', 'An account with this email or phone already exists.');
      throw e;
    }
  }

  @Patch('accounts/:id')
  async patchAccount(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(accountPatch, body);
    if (idParam(id) === a.id && b.active === false) throw badRequest('cannot_block_self', 'You cannot block your own account.');
    const hash = b.password ? await hashPassword(b.password) : undefined;
    await this.db.tx(async (tx) => {
      const row = await tx.one<{ staff: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM account_roles r WHERE r.account_id=a.id AND r.role_code <> 'customer') AS staff FROM accounts a WHERE a.id=$1 FOR UPDATE`, [id]);
      if (!row) throw notFound('Account not found.');
      if (hash && !row.staff) throw badRequest('no_password_login', 'Customers sign in with a mobile code, not a password.');
      await tx.query(
        `UPDATE accounts SET active = COALESCE($2, active), password_hash = COALESCE($3, password_hash), display_name = COALESCE($4, display_name),
                failed_logins = CASE WHEN $3::text IS NULL THEN failed_logins ELSE 0 END,
                locked_until = CASE WHEN $3::text IS NULL THEN locked_until ELSE NULL END, updated_at = now() WHERE id=$1`,
        [id, b.active ?? null, hash ?? null, b.name ?? null]);
      // Blocking an account or changing its password signs it out everywhere at once.
      if (b.active === false || hash) await AuthService.revokeAll(tx, id);
      await this.audit(tx, a, 'account.update', 'account', id, { active: b.active, name: b.name, passwordChanged: Boolean(hash) });
    });
    return { id, updated: true };
  }

  @Get('customers')
  async customers(@Query() query: unknown) {
    const f = parse(z.strictObject({ q: z.string().trim().max(60).optional(), ...page }), query);
    return (await this.db.query(
      `SELECT a.id, a.display_name AS name, a.phone_e164 AS phone, a.email, a.active, a.created_at AS "joinedAt",
              (SELECT count(*)::int FROM orders o WHERE o.customer_id=a.id) AS orders
         FROM accounts a JOIN account_roles r ON r.account_id=a.id AND r.role_code='customer'
        WHERE ($1::text IS NULL OR a.phone_e164 LIKE '%' || $1 || '%' OR a.display_name ILIKE '%' || $1 || '%')
        ORDER BY a.created_at DESC LIMIT $2 OFFSET $3`, [f.q?.replace(/[%_\\]/g, '') || null, f.limit, f.offset])).rows;
  }

  // ----- stock -----
  /** The product's first picture as a full address, or null. */
  private readonly withImage = <T extends { image?: string | null }>(p: T) => ({ ...p, image: this.catalogue.url(p.image) });

  @Get('inventory')
  async inventory(@Query() query: unknown) {
    const f = parse(z.strictObject({ low: z.enum(['true', 'false']).optional(), ...page }), query);
    return (await this.db.query(
      `SELECT p.id AS "productId", p.slug, p.name, p.active, l.stock_unit AS unit, l.on_hand AS "onHand", l.reserved, l.available,
              l.low_stock_limit AS "lowStockLimit", l.is_low_stock AS "isLowStock", ${PRODUCT_IMAGE}
         FROM inventory_levels l JOIN products p ON p.id=l.product_id
        WHERE ($1::boolean IS NULL OR l.is_low_stock = $1) ORDER BY l.is_low_stock DESC, p.name LIMIT $2 OFFSET $3`,
      [f.low === undefined ? null : f.low === 'true', f.limit, f.offset])).rows.map(this.withImage);
  }

  /** Restock (positive) or correction (negative), in the product's stock unit: grams, millilitres or pieces. */
  @Post('inventory/:productId/adjust') @HttpCode(200)
  async adjust(@CurrentActor() a: Actor, @Param('productId') productId: string, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    const b = parse(z.strictObject({ delta: z.number().int().refine((n) => n !== 0, 'must not be zero'), reason: text(200) }), body);
    const idem = `adjust:${idempotencyKey(key)}`;
    idParam(productId);
    return this.db.tx(async (tx) => {
      const inv = await tx.one<{ on_hand: number; reserved: number }>(`SELECT on_hand, reserved FROM inventory WHERE product_id=$1 FOR UPDATE`, [productId]);
      if (!inv) throw notFound('Product not found.');
      const done = await tx.one(`SELECT 1 FROM inventory_movements WHERE idempotency_key=$1`, [idem]);
      if (!done) {
        if (inv.on_hand + b.delta < inv.reserved) throw conflict('stock_reserved', 'That would leave less stock than is already promised to open orders.', { reserved: inv.reserved, onHand: inv.on_hand });
        await tx.query(`UPDATE inventory SET on_hand = on_hand + $2, updated_at = now() WHERE product_id=$1`, [productId, b.delta]);
        await tx.query(
          `INSERT INTO inventory_movements(product_id, actor_id, kind, on_hand_delta, reserved_delta, reason, idempotency_key) VALUES ($1,$2,$3,$4,0,$5,$6)`,
          [productId, a.id, b.delta > 0 ? 'restock' : 'adjustment', b.delta, b.reason, idem]);
        await syncStockAlerts(tx, [productId]);
        await this.audit(tx, a, 'inventory.adjust', 'product', productId, b);
      }
      return tx.one(`SELECT on_hand AS "onHand", reserved, available, low_stock_limit AS "lowStockLimit", is_low_stock AS "isLowStock" FROM inventory_levels WHERE product_id=$1`, [productId]);
    });
  }

  @Get('stock-alerts')
  async stockAlerts(@Query() query: unknown) {
    const f = parse(z.strictObject({ open: z.enum(['true', 'false']).default('true'), ...page }), query);
    return (await this.db.query(
      `SELECT al.id, al.product_id AS "productId", p.name, p.stock_unit AS unit, al.available_at_trigger AS "availableAtTrigger",
              al.threshold_at_trigger AS "limitAtTrigger", al.triggered_at AS "triggeredAt", al.acknowledged_at AS "acknowledgedAt", al.resolved_at AS "resolvedAt", ${PRODUCT_IMAGE}
         FROM low_stock_alerts al JOIN products p ON p.id=al.product_id
        WHERE ($1 AND al.resolved_at IS NULL) OR (NOT $1 AND al.resolved_at IS NOT NULL) ORDER BY al.triggered_at DESC LIMIT $2 OFFSET $3`,
      [f.open === 'true', f.limit, f.offset])).rows.map(this.withImage);
  }

  @Post('stock-alerts/:id/acknowledge') @HttpCode(204)
  async acknowledge(@CurrentActor() a: Actor, @Param('id') id: string) {
    const r = await this.db.query(`UPDATE low_stock_alerts SET acknowledged_by=$2, acknowledged_at=COALESCE(acknowledged_at, now()) WHERE id=$1`, [idParam(id), a.id]);
    if (r.rowCount === 0) throw notFound('Alert not found.');
  }

  // ----- pictures and video for products, categories and banners -----
  @Post('media') @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 40 * 1024 * 1024, files: 1 } }))
  async upload(@CurrentActor() a: Actor, @UploadedFile() file: Upload | undefined, @Body() body: unknown) {
    const b = parse(z.strictObject({ purpose: z.enum(['product', 'category', 'banner', 'brand']) }), body);
    const kind = file ? sniffImage(file.buffer) ?? (b.purpose === 'banner' ? sniffVideo(file.buffer) : null) : null;
    if (!file || !kind) throw badRequest('file_invalid', 'Upload a JPG, PNG or WebP picture (MP4 video is allowed for banners).');
    if (kind.mime !== 'video/mp4' && file.size > 5 * 1024 * 1024) throw badRequest('file_too_large', 'Pictures must be 5 MB or smaller.');
    const key = `${b.purpose}/${randomUUID()}.${kind.ext}`;
    await this.storage.put('public', key, file.buffer, kind.mime);
    const m = await this.db.one<{ id: string }>(
      `INSERT INTO media_assets(storage_key, mime_type, bytes, visibility, purpose, uploaded_by) VALUES ($1,$2,$3,'public',$4,$5) RETURNING id`,
      [key, kind.mime, file.size, b.purpose, a.id]);
    return { id: m!.id, url: this.storage.publicUrl(key), mimeType: kind.mime };
  }

  // ----- products and pack sizes -----
  @Get('products')
  async products(@Query() query: unknown) {
    const f = parse(z.strictObject({ q: z.string().trim().max(60).optional(), ...page }), query);
    return (await this.db.query(
      `SELECT p.id, p.slug, p.name, p.local_name AS "localName", p.active, c.slug AS category, s.slug AS subcategory, p.stock_unit AS "stockUnit",
              p.low_stock_limit AS "lowStockLimit", p.sort_order AS "sortOrder", l.available, l.is_low_stock AS "isLowStock", ${PRODUCT_IMAGE},
              (SELECT json_agg(json_build_object('id', v.id, 'label', v.label, 'stockUsage', v.stock_usage, 'pricePaise', v.price_paise,
                       'mrpPaise', v.mrp_paise, 'active', v.active) ORDER BY v.sort_order, v.price_paise) FROM product_variants v WHERE v.product_id=p.id) AS variants
         FROM products p JOIN categories c ON c.id=p.category_id JOIN subcategories s ON s.id=p.subcategory_id LEFT JOIN inventory_levels l ON l.product_id=p.id
        WHERE ($1::text IS NULL OR p.name ILIKE '%' || $1 || '%' OR p.local_name ILIKE '%' || $1 || '%')
        ORDER BY c.sort_order, p.sort_order, p.name LIMIT $2 OFFSET $3`, [f.q?.replace(/[%_\\]/g, '') || null, f.limit, f.offset])).rows.map(this.withImage);
  }

  @Post('products')
  async createProduct(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(productBody, body);
    for (const v of b.variants) if (v.mrpPaise < v.pricePaise) throw badRequest('invalid_input', 'MRP cannot be lower than the selling price.');
    try {
      return await this.db.tx(async (tx) => {
        const sub = await tx.one<{ id: string; category_id: string }>(
          `SELECT s.id, s.category_id FROM subcategories s JOIN categories c ON c.id=s.category_id WHERE c.slug=$1 AND s.slug=$2`, [b.categorySlug, b.subcategorySlug]);
        if (!sub) throw badRequest('subcategory_invalid', 'Choose a sub-category that belongs to the category.');
        let groupId: string | null = null;
        if (b.varietyGroup) {
          groupId = (await tx.one<{ id: string }>(
            `INSERT INTO variety_groups(name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`, [b.varietyGroup]))!.id;
        }
        const p = (await tx.one<{ id: string }>(
          `INSERT INTO products(slug, category_id, subcategory_id, variety_group_id, name, local_name, keywords, description, origin, shelf_life, tags, rating, stock_unit, low_stock_limit)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
          [b.slug, sub.category_id, sub.id, groupId, b.name, b.localName, b.keywords, b.description, b.origin, b.shelfLife, b.tags, b.rating, b.stockUnit, b.lowStockLimit]))!;
        await tx.query(`INSERT INTO inventory(product_id, on_hand) VALUES ($1,$2)`, [p.id, b.openingStock]);
        if (b.openingStock > 0) {
          await tx.query(`INSERT INTO inventory_movements(product_id, actor_id, kind, on_hand_delta, reserved_delta, reason, idempotency_key) VALUES ($1,$2,'restock',$3,0,'Opening stock',$4)`,
            [p.id, a.id, b.openingStock, `opening:${p.id}`]);
        }
        for (const [i, v] of b.variants.entries()) {
          await tx.query(`INSERT INTO product_variants(product_id, sku, label, stock_usage, price_paise, mrp_paise, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [p.id, `${b.slug}-${i + 1}-${randomUUID().slice(0, 6)}`, v.label, v.stockUsage, v.pricePaise, v.mrpPaise, v.sortOrder ?? i]);
        }
        await this.setImages(tx, p.id, b.imageIds);
        await syncStockAlerts(tx, [p.id]);
        await this.audit(tx, a, 'product.create', 'product', p.id, { slug: b.slug, name: b.name });
        return { id: p.id, slug: b.slug };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('product_exists', 'A product with this web name or a duplicate pack size already exists.');
      throw e;
    }
  }

  private async setImages(q: Queryable, productId: string, imageIds: string[]) {
    const ok = (await q.query(`SELECT id FROM media_assets WHERE id = ANY($1::uuid[]) AND purpose='product' AND visibility='public'`, [imageIds])).rows.length;
    if (ok !== new Set(imageIds).size) throw badRequest('image_invalid', 'Use pictures uploaded as product pictures.');
    await q.query(`DELETE FROM product_images WHERE product_id=$1`, [productId]);
    for (const [i, id] of imageIds.entries()) await q.query(`INSERT INTO product_images(product_id, media_id, sort_order) VALUES ($1,$2,$3)`, [productId, id, i]);
  }

  @Patch('products/:id')
  async patchProduct(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(productPatch, body);
    idParam(id);
    await this.db.tx(async (tx) => {
      let categoryId: string | undefined; let subcategoryId: string | undefined; let groupId: string | null | undefined;
      if (b.categorySlug || b.subcategorySlug) {
        if (!b.categorySlug || !b.subcategorySlug) throw badRequest('invalid_input', 'Send both the category and the sub-category to move a product.');
        const sub = await tx.one<{ id: string; category_id: string }>(
          `SELECT s.id, s.category_id FROM subcategories s JOIN categories c ON c.id=s.category_id WHERE c.slug=$1 AND s.slug=$2`, [b.categorySlug, b.subcategorySlug]);
        if (!sub) throw badRequest('subcategory_invalid', 'Choose a sub-category that belongs to the category.');
        categoryId = sub.category_id; subcategoryId = sub.id;
      }
      if (b.varietyGroup === null) groupId = null;
      else if (b.varietyGroup) {
        groupId = (await tx.one<{ id: string }>(
          `INSERT INTO variety_groups(name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`, [b.varietyGroup]))!.id;
      }
      const { sets, values } = setClause({
        category: ['category_id', categoryId], subcategory: ['subcategory_id', subcategoryId], group: ['variety_group_id', groupId],
        name: ['name', b.name], localName: ['local_name', b.localName], description: ['description', b.description], origin: ['origin', b.origin],
        shelfLife: ['shelf_life', b.shelfLife], keywords: ['keywords', b.keywords], tags: ['tags', b.tags], rating: ['rating', b.rating],
        active: ['active', b.active], lowStockLimit: ['low_stock_limit', b.lowStockLimit], sortOrder: ['sort_order', b.sortOrder],
      }, 2);
      const r = await tx.query(`UPDATE products SET ${[...sets, 'updated_at = now()'].join(', ')} WHERE id=$1`, [id, ...values]);
      if (r.rowCount === 0) throw notFound('Product not found.');
      if (b.imageIds) await this.setImages(tx, id, b.imageIds);
      // Changing a product's own low-stock limit can open or close its alert straight away.
      await syncStockAlerts(tx, [id]);
      await this.audit(tx, a, 'product.update', 'product', id, b);
    });
    return { id, updated: true };
  }

  @Post('products/:id/variants')
  async addVariant(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(variantBody, body);
    if (b.mrpPaise < b.pricePaise) throw badRequest('invalid_input', 'MRP cannot be lower than the selling price.');
    try {
      const v = await this.db.one<{ id: string }>(
        `INSERT INTO product_variants(product_id, sku, label, stock_usage, price_paise, mrp_paise, sort_order)
         SELECT p.id, p.slug || '-' || $7, $2, $3, $4, $5, $6 FROM products p WHERE p.id=$1 RETURNING id`,
        [idParam(id), b.label, b.stockUsage, b.pricePaise, b.mrpPaise, b.sortOrder ?? 99, randomUUID().slice(0, 8)]);
      if (!v) throw notFound('Product not found.');
      await this.audit(this.db, a, 'variant.create', 'variant', v.id, b);
      return { id: v.id };
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('variant_exists', 'This product already has that pack size.');
      throw e;
    }
  }

  @Patch('variants/:id')
  async patchVariant(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(variantPatch, body);
    const { sets, values } = setClause({ label: ['label', b.label], price: ['price_paise', b.pricePaise], mrp: ['mrp_paise', b.mrpPaise], active: ['active', b.active], sort: ['sort_order', b.sortOrder] }, 2);
    if (sets.length === 0) throw badRequest('invalid_input', 'Nothing to change.');
    try {
      const r = await this.db.query(`UPDATE product_variants SET ${sets.join(', ')} WHERE id=$1`, [idParam(id), ...values]);
      if (r.rowCount === 0) throw notFound('Pack size not found.');
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === '23514') throw badRequest('invalid_input', 'MRP cannot be lower than the selling price.');
      if (code === '23505') throw conflict('variant_exists', 'This product already has that pack size.');
      throw e;
    }
    // Orders already placed keep the price they were placed at.
    await this.audit(this.db, a, 'variant.update', 'variant', id, b);
    return { id, updated: true };
  }

  // ----- offers: coupons, banners, delivery terms -----
  @Get('coupons')
  async coupons() {
    return (await this.db.query(
      `SELECT c.id, c.code, c.title, c.description, c.kind, c.value, c.min_order_paise AS "minOrderPaise", c.max_discount_paise AS "maxDiscountPaise",
              c.first_order_only AS "firstOrderOnly", c.per_customer_limit AS "perCustomerLimit", c.total_limit AS "totalLimit",
              c.starts_at AS "startsAt", c.ends_at AS "endsAt", c.active,
              (SELECT count(*)::int FROM coupon_redemptions r WHERE r.coupon_id=c.id AND r.state <> 'released') AS used
         FROM coupons c ORDER BY c.code`)).rows;
  }

  @Post('coupons')
  async createCoupon(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(couponBody, body);
    if (b.kind === 'percent' && b.value > 100) throw badRequest('invalid_input', 'A percentage coupon cannot exceed 100%.');
    try {
      const c = await this.db.one<{ id: string }>(
        `INSERT INTO coupons(code, title, description, kind, value, min_order_paise, max_discount_paise, first_order_only, per_customer_limit, total_limit, starts_at, ends_at, active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
        [b.code, b.title, b.description, b.kind, b.value, b.minOrderPaise, b.maxDiscountPaise ?? null, b.firstOrderOnly, b.perCustomerLimit ?? null, b.totalLimit ?? null, b.startsAt ?? null, b.endsAt ?? null, b.active]);
      await this.audit(this.db, a, 'coupon.create', 'coupon', c!.id, b);
      return { id: c!.id, code: b.code };
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === '23505') throw conflict('coupon_exists', 'A coupon with this code already exists.');
      if (code === '23514') throw badRequest('invalid_input', 'Check the coupon dates and amounts.');
      throw e;
    }
  }

  @Patch('coupons/:id')
  async patchCoupon(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(couponBody.omit({ code: true, kind: true }).partial(), body);
    const { sets, values } = setClause({
      title: ['title', b.title], description: ['description', b.description], value: ['value', b.value], min: ['min_order_paise', b.minOrderPaise],
      max: ['max_discount_paise', b.maxDiscountPaise], first: ['first_order_only', b.firstOrderOnly], per: ['per_customer_limit', b.perCustomerLimit],
      total: ['total_limit', b.totalLimit], starts: ['starts_at', b.startsAt], ends: ['ends_at', b.endsAt], active: ['active', b.active],
    }, 2);
    if (sets.length === 0) throw badRequest('invalid_input', 'Nothing to change.');
    try {
      const r = await this.db.query(`UPDATE coupons SET ${sets.join(', ')} WHERE id=$1`, [idParam(id), ...values]);
      if (r.rowCount === 0) throw notFound('Coupon not found.');
    } catch (e) {
      if ((e as { code?: string }).code === '23514') throw badRequest('invalid_input', 'Check the coupon dates and amounts.');
      throw e;
    }
    await this.audit(this.db, a, 'coupon.update', 'coupon', id, b);
    return { id, updated: true };
  }

  @Get('banners')
  async banners() {
    const rows = (await this.db.query(
      `SELECT b.id, b.label, b.title, b.subtitle, b.cta, b.tone, b.placement, b.sort_order AS "sortOrder", b.active, b.starts_at AS "startsAt", b.ends_at AS "endsAt",
              c.slug AS category, im.storage_key AS image, vd.storage_key AS video
         FROM banners b JOIN media_assets im ON im.id=b.image_id LEFT JOIN media_assets vd ON vd.id=b.video_id LEFT JOIN categories c ON c.id=b.category_id
        ORDER BY b.sort_order`)).rows;
    return rows.map((b) => ({ ...b, image: this.catalogue.url(b.image), video: this.catalogue.url(b.video) }));
  }

  private async bannerRefs(b: { imageId?: string; videoId?: string | null; categorySlug?: string | null }) {
    const media = async (id: string, like: string) => {
      if (!(await this.db.one(`SELECT 1 FROM media_assets WHERE id=$1 AND purpose='banner' AND visibility='public' AND mime_type LIKE $2`, [id, like]))) {
        throw badRequest('media_invalid', 'Use a picture or video uploaded for banners.');
      }
    };
    if (b.imageId) await media(b.imageId, 'image/%');
    if (b.videoId) await media(b.videoId, 'video/%');
    if (!b.categorySlug) return b.categorySlug === null ? null : undefined;
    const c = await this.db.one<{ id: string }>(`SELECT id FROM categories WHERE slug=$1`, [b.categorySlug]);
    if (!c) throw badRequest('category_invalid', 'Choose an existing category.');
    return c.id;
  }

  @Post('banners')
  async createBanner(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(bannerBody, body);
    const categoryId = await this.bannerRefs(b);
    const r = await this.db.one<{ id: string }>(
      `INSERT INTO banners(label, title, subtitle, cta, image_id, video_id, category_id, placement, tone, sort_order, active, starts_at, ends_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [b.label, b.title, b.subtitle, b.cta, b.imageId, b.videoId ?? null, categoryId ?? null, b.placement, b.tone, b.sortOrder, b.active, b.startsAt ?? null, b.endsAt ?? null]);
    await this.audit(this.db, a, 'banner.create', 'banner', r!.id, b);
    return { id: r!.id };
  }

  @Patch('banners/:id')
  async patchBanner(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(bannerBody.partial(), body);
    const categoryId = await this.bannerRefs(b);
    const { sets, values } = setClause({
      label: ['label', b.label], title: ['title', b.title], subtitle: ['subtitle', b.subtitle], cta: ['cta', b.cta], image: ['image_id', b.imageId],
      video: ['video_id', b.videoId], category: ['category_id', categoryId], placement: ['placement', b.placement], tone: ['tone', b.tone],
      sort: ['sort_order', b.sortOrder], active: ['active', b.active], starts: ['starts_at', b.startsAt], ends: ['ends_at', b.endsAt],
    }, 2);
    if (sets.length === 0) throw badRequest('invalid_input', 'Nothing to change.');
    const r = await this.db.query(`UPDATE banners SET ${sets.join(', ')} WHERE id=$1`, [idParam(id), ...values]);
    if (r.rowCount === 0) throw notFound('Banner not found.');
    await this.audit(this.db, a, 'banner.update', 'banner', id, b);
    return { id, updated: true };
  }

  @Get('pricing')
  pricing() {
    return this.catalogue.appConfig();
  }

  /** New delivery terms apply to orders placed from now on; earlier orders keep the terms they were placed under. */
  @Post('pricing')
  async setPricing(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(policyBody, body);
    const p = await this.db.one<{ id: string }>(
      `INSERT INTO pricing_policies(effective_from, delivery_fee_paise, free_delivery_min_paise, add_items_window_minutes, created_by, handling_fee_paise, extra_charges)
       VALUES (clock_timestamp(), $1,$2,$3,$4,$5,$6) RETURNING id`, [b.deliveryFeePaise, b.freeDeliveryMinPaise, b.addItemsWindowMinutes, a.id, b.handlingFeePaise, JSON.stringify(b.extraCharges)]);
    await this.audit(this.db, a, 'pricing.update', 'pricing_policy', p!.id, b);
    return this.catalogue.appConfig();
  }

  // ----- small content -----
  @Put('settings/:key')
  async setting(@CurrentActor() a: Actor, @Param('key') key: string, @Body() body: unknown) {
    const schemas = {
      popular_searches: z.strictObject({ value: z.array(text(40)).max(12) }),
      support: z.strictObject({ value: z.strictObject({ hours: text(60), phone: z.string().max(20).nullable(), email: z.string().email().nullable() }) }),
      // Where order alerts go on WhatsApp; null switches it off.
      admin_alerts: z.strictObject({ value: z.strictObject({ whatsapp: phoneSchema.transform(normalisePhone).nullable() }) }),
      // Charges offered when the Super Admin cancels a paid order; each can still be changed or removed there.
      refund_deductions: z.strictObject({ value: charges }),
      delivery_terms: z.strictObject({ value: z.string().trim().max(5000) }),
    } as const;
    if (!(key in schemas)) throw notFound('Unknown setting.');
    const b = parse(schemas[key as keyof typeof schemas], body);
    await this.db.query(
      `INSERT INTO app_settings(key, value, updated_by) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=now()`,
      [key, JSON.stringify(b.value), a.id]);
    await this.audit(this.db, a, 'setting.update', 'setting', null, { key });
    return { key, value: b.value };
  }

  @Put('pages/:slug')
  async page(@CurrentActor() a: Actor, @Param('slug') s: string, @Body() body: unknown) {
    const b = parse(z.strictObject({ title: text(120), body: z.string().max(50_000), published: z.boolean() }), body);
    await this.db.query(
      `INSERT INTO content_pages(slug, title, body, published, updated_by) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (slug) DO UPDATE SET title=EXCLUDED.title, body=EXCLUDED.body, published=EXCLUDED.published, updated_by=EXCLUDED.updated_by, updated_at=now()`,
      [parse(slug, s), b.title, b.body, b.published, a.id]);
    await this.audit(this.db, a, 'page.update', 'page', null, { slug: s, title: b.title, published: b.published });
    return { slug: s, updated: true };
  }

  // ----- refunds owed after cancelling an order that was already paid -----
  @Get('refunds')
  async refunds() {
    return (await this.db.query(
      `SELECT r.id, r.amount_paise AS "amountPaise", r.reason, r.status, r.created_at AS "createdAt", o.id AS "orderId", (p.provider='razorpay' AND p.provider_payment_id IS NOT NULL) AS "canSend", o.order_number::text AS "orderNumber", p.method
         FROM refunds r JOIN payments p ON p.id=r.payment_id JOIN orders o ON o.id=p.order_id ORDER BY r.created_at DESC LIMIT 200`)).rows;
  }

  /** Sends the money back through Razorpay. */
  @Post('refunds/:id/send') @HttpCode(200)
  async sendRefund(@CurrentActor() a: Actor, @Param('id') id: string) {
    await this.razorpay.sendRefund(idParam(id));
    await this.audit(this.db, a, 'refund.send', 'refund', id);
    return { id, status: 'succeeded' };
  }

  /** Records a refund that was already paid some other way, for example by hand in the Razorpay dashboard. */
  @Post('refunds/:id/settle') @HttpCode(200)
  async settle(@CurrentActor() a: Actor, @Param('id') id: string) {
    await this.db.tx(async (tx) => {
      const r = await tx.one(`SELECT 1 FROM refunds WHERE id=$1 AND status IN ('pending','failed') AND (sending_until IS NULL OR sending_until < now()) FOR UPDATE`, [idParam(id)]);
      if (!r) throw notFound('No pending refund with this id.');
      await this.razorpay.finishRefund(tx, id, null);
      await this.audit(tx, a, 'refund.settle', 'refund', id);
    });
    return { id, status: 'succeeded' };
  }
}
