import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CatalogueService, MAX_QTY_PER_LINE } from '../catalogue/catalogue.service';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../common/http';
import { CONFIG, Config } from '../config';
import { Db, Queryable, Tx, isUniqueViolation } from '../db';
import { notify } from '../notify/notify';
import { STORAGE, Storage, sniffImage } from '../storage/storage';
import { CouponRule, computeBill } from './pricing';
import { StockNeed, lockAndCheckStock, moveStock, syncStockAlerts } from './stock';

export interface ItemInput { variantId: string; quantity: number }
export type PaymentMethod = 'cod' | 'upi' | 'card';
export type OrderView = 'customer' | 'admin' | 'rider';
interface PricedLine extends StockNeed { label: string; pricePaise: number; mrpPaise: number }
interface CouponRow extends CouponRule { id: string; code: string }

const ACTIVE = ['placed', 'packed', 'out_for_delivery'];
const num = (n: number) => `RC${n}`;

@Injectable()
export class OrdersService {
  constructor(private readonly db: Db, private readonly catalogue: CatalogueService, @Inject(STORAGE) private readonly storage: Storage,
    @Inject(CONFIG) private readonly config: Config) {}

  // ---------- shared building blocks ----------

  private async resolveLines(q: Queryable, items: ItemInput[]): Promise<PricedLine[]> {
    const merged = new Map<string, number>();
    for (const i of items) merged.set(i.variantId, (merged.get(i.variantId) ?? 0) + i.quantity);
    for (const [variantId, quantity] of merged) {
      if (quantity > MAX_QTY_PER_LINE) throw badRequest('quantity_too_high', `You can order at most ${MAX_QTY_PER_LINE} of one item.`, { variantId });
    }
    const rows = (await q.query<{ id: string; product_id: string; label: string; price_paise: number; mrp_paise: number; stock_usage: number; name: string }>(
      `SELECT v.id, v.product_id, v.label, v.price_paise, v.mrp_paise, v.stock_usage, p.name
         FROM product_variants v JOIN products p ON p.id = v.product_id JOIN categories c ON c.id = p.category_id
         JOIN subcategories s ON s.id = p.subcategory_id
        WHERE v.id = ANY($1::uuid[]) AND v.active AND p.active AND c.active AND s.active`, [[...merged.keys()]])).rows;
    const missing = [...merged.keys()].filter((id) => !rows.some((r) => r.id === id));
    if (missing.length) throw conflict('items_unavailable', 'Some items are no longer sold.', { variantIds: missing });
    return rows.map((r) => ({
      variantId: r.id, productId: r.product_id, productName: r.name, label: r.label,
      pricePaise: r.price_paise, mrpPaise: r.mrp_paise, usage: r.stock_usage, quantity: merged.get(r.id)!,
    }));
  }

  private async resolveCoupon(q: Queryable, customerId: string, code: string, subtotal: number, lock: boolean): Promise<CouponRow> {
    const c = (await q.query(
      `SELECT id, code, kind, value, min_order_paise, max_discount_paise, first_order_only, per_customer_limit, total_limit
         FROM coupons WHERE code = $1 AND active AND (starts_at IS NULL OR starts_at <= now()) AND (ends_at IS NULL OR ends_at > now())
         ${lock ? 'FOR UPDATE' : ''}`, [code.trim().toUpperCase()])).rows[0];
    if (!c) throw badRequest('coupon_invalid', 'This coupon code is not valid.');
    if (subtotal < c.min_order_paise) throw badRequest('coupon_min_order', 'Add more items to use this coupon.', { minOrderPaise: c.min_order_paise });
    if (c.first_order_only) {
      const prior = (await q.query(`SELECT 1 FROM orders WHERE customer_id=$1 AND status <> 'cancelled' LIMIT 1`, [customerId])).rows[0];
      if (prior) throw badRequest('coupon_first_order_only', 'This coupon is only for your first order.');
    }
    if (c.per_customer_limit !== null || c.total_limit !== null) {
      const used = (await q.query<{ mine: number; everyone: number }>(
        `SELECT count(*) FILTER (WHERE customer_id=$2)::int AS mine, count(*)::int AS everyone
           FROM coupon_redemptions WHERE coupon_id=$1 AND state <> 'released'`, [c.id, customerId])).rows[0]!;
      if (c.per_customer_limit !== null && used.mine >= c.per_customer_limit) throw badRequest('coupon_used', 'You have already used this coupon.');
      if (c.total_limit !== null && used.everyone >= c.total_limit) throw badRequest('coupon_exhausted', 'This coupon is no longer available.');
    }
    return { id: c.id, code: c.code, kind: c.kind, value: c.value, minOrderPaise: c.min_order_paise, maxDiscountPaise: c.max_discount_paise };
  }

  private checkMethod(method: PaymentMethod) {
    if (!this.catalogue.paymentMethods().includes(method)) throw badRequest('payment_method_unavailable', 'This payment option is not available yet.');
  }

  private async recordPayment(tx: Tx, p: { orderId: string; additionId: string | null; method: PaymentMethod; amount: number; key: string }) {
    // Cash is collected at the door. Razorpay payments wait for a verified payment; "demo" marks them paid without a gateway (never in production).
    const [provider, status] = p.method === 'cod' ? ['cod', 'pending'] : this.config.onlinePayments === 'razorpay' ? ['razorpay', 'pending'] : ['demo', 'paid'];
    await tx.query(
      `INSERT INTO payments(order_id, addition_id, method, provider, status, amount_paise, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [p.orderId, p.additionId, p.method, provider, status, p.amount, p.key]);
  }

  private async insertItems(tx: Tx, orderId: string, additionId: string | null, lines: PricedLine[]) {
    for (const l of lines) {
      await tx.query(
        `INSERT INTO order_items(order_id, product_id, variant_id, addition_id, product_name, variant_label, unit_price_paise, unit_mrp_paise, stock_usage_per_item, quantity)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [orderId, l.productId, l.variantId, additionId, l.productName, l.label, l.pricePaise, l.mrpPaise, l.usage, l.quantity]);
    }
  }

  private async history(q: Queryable, orderId: string, from: string | null, to: string, actorId: string | null, note?: string) {
    await q.query(`INSERT INTO order_status_history(order_id, from_status, to_status, changed_by, note) VALUES ($1,$2,$3,$4,$5)`, [orderId, from, to, actorId, note ?? null]);
  }

  /** One checkout at a time per customer, so coupon limits and double taps cannot race each other. */
  private lockCustomer(tx: Tx, customerId: string) {
    return tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`checkout:${customerId}`]);
  }

  // ---------- customer: quote, place, add items, cancel ----------

  /** Bill preview for the cart screen; writes nothing. */
  async quote(customerId: string, input: { items: ItemInput[]; couponCode?: string; addToOrderId?: string }) {
    const lines = await this.resolveLines(this.db, input.items);
    await lockAndCheckStock(this.db, lines, false);
    const p = await this.catalogue.policy();
    const policy = { deliveryFeePaise: p.delivery_fee_paise, freeDeliveryMinPaise: p.free_delivery_min_paise };
    if (input.addToOrderId) {
      if (input.couponCode) throw badRequest('coupon_not_allowed', 'Coupons cannot be used on items added to an order.');
      const o = await this.db.one<{ ok: boolean }>(
        `SELECT can_add_items(placed_at, add_items_until, status, now()) AS ok FROM orders WHERE id=$1 AND customer_id=$2`, [input.addToOrderId, customerId]);
      if (!o) throw notFound('Order not found.');
      if (!o.ok) throw conflict('add_items_closed', 'The time to add items to this order has ended.');
      return { ...computeBill(lines, policy, undefined, { freeDelivery: true }), couponCode: null };
    }
    const subtotal = lines.reduce((s, l) => s + l.pricePaise * l.quantity, 0);
    const coupon = input.couponCode ? await this.resolveCoupon(this.db, customerId, input.couponCode, subtotal, false) : undefined;
    return { ...computeBill(lines, policy, coupon), couponCode: coupon?.code ?? null };
  }

  async place(customerId: string, input: { items: ItemInput[]; addressId: string; paymentMethod: PaymentMethod; couponCode?: string }, idempotencyKey: string) {
    this.checkMethod(input.paymentMethod);
    const run = () => this.db.tx(async (tx) => {
      await this.lockCustomer(tx, customerId);
      // The same request sent twice (retry, double tap) returns the order already created.
      const existing = await tx.one<{ id: string }>(`SELECT id FROM orders WHERE customer_id=$1 AND idempotency_key=$2`, [customerId, idempotencyKey]);
      if (existing) return existing.id;
      const lines = await this.resolveLines(tx, input.items);
      const address = await tx.one(
        `SELECT label, recipient_name AS "recipientName", phone_e164 AS phone, house, street, landmark, city, state, pincode, latitude, longitude
           FROM addresses WHERE id=$1 AND account_id=$2`, [input.addressId, customerId]);
      if (!address) throw badRequest('address_invalid', 'Please choose a delivery address.');
      const needed = await lockAndCheckStock(tx, lines, true);
      const p = await this.catalogue.policy(tx);
      const subtotal = lines.reduce((s, l) => s + l.pricePaise * l.quantity, 0);
      const coupon = input.couponCode ? await this.resolveCoupon(tx, customerId, input.couponCode, subtotal, true) : undefined;
      const bill = computeBill(lines, { deliveryFeePaise: p.delivery_fee_paise, freeDeliveryMinPaise: p.free_delivery_min_paise }, coupon);
      const order = (await tx.query<{ id: string; order_number: number }>(
        `INSERT INTO orders(customer_id, address_snapshot, pricing_policy_id, add_items_until, subtotal_paise, delivery_fee_paise, discount_paise, total_paise, coupon_id, idempotency_key)
         VALUES ($1,$2,$3, now() + make_interval(mins => $4), $5,$6,$7,$8,$9,$10) RETURNING id, order_number`,
        [customerId, JSON.stringify(address), p.id, p.add_items_window_minutes, bill.subtotalPaise, bill.deliveryFeePaise, bill.discountPaise, bill.totalPaise, coupon?.id ?? null, idempotencyKey])).rows[0]!;
      await this.insertItems(tx, order.id, null, lines);
      await moveStock(tx, needed, { kind: 'reserve', orderId: order.id, actorId: customerId, scope: `order:${order.id}`, reason: 'Order placed' });
      if (coupon) {
        await tx.query(`INSERT INTO coupon_redemptions(coupon_id, customer_id, order_id, discount_paise, state) VALUES ($1,$2,$3,$4,'applied')`,
          [coupon.id, customerId, order.id, bill.discountPaise]);
      }
      await this.recordPayment(tx, { orderId: order.id, additionId: null, method: input.paymentMethod, amount: bill.totalPaise, key: `order:${order.id}` });
      await this.history(tx, order.id, null, 'placed', customerId);
      await notify(tx, {
        recipientId: customerId, orderId: order.id, eventType: 'order_placed', dedupeKey: `order:${order.id}:placed`,
        title: `Order #${num(order.order_number)} placed`, body: 'Thank you! We are getting your order ready.',
      });
      await syncStockAlerts(tx, [...needed.keys()]);
      return order.id;
    });
    let orderId: string;
    try {
      orderId = await run();
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      orderId = await run(); // lost a race with the same idempotency key; the retry finds the first order
    }
    return this.getOne({ view: 'customer', orderId, actorId: customerId });
  }

  /** "Forgot to add something?" – extra items on an order inside its time window, with no delivery fee. */
  async addItems(customerId: string, orderId: string, input: { items: ItemInput[]; paymentMethod: PaymentMethod }, idempotencyKey: string) {
    this.checkMethod(input.paymentMethod);
    // Online payment for added items needs its own pending/confirm flow; until then they are paid at the door.
    if (this.config.onlinePayments === 'razorpay' && input.paymentMethod !== 'cod') {
      throw badRequest('payment_method_unavailable', 'Items added to an order are paid on delivery (cash or UPI to the rider).');
    }
    await this.db.tx(async (tx) => {
      await this.lockCustomer(tx, customerId);
      const o = await tx.one<{ id: string; order_number: number; ok: boolean }>(
        `SELECT id, order_number, can_add_items(placed_at, add_items_until, status, now()) AS ok FROM orders WHERE id=$1 AND customer_id=$2 FOR UPDATE`, [orderId, customerId]);
      if (!o) throw notFound('Order not found.');
      if (await tx.one(`SELECT 1 FROM order_additions WHERE order_id=$1 AND idempotency_key=$2`, [orderId, idempotencyKey])) return;
      if (!o.ok) throw conflict('add_items_closed', 'The time to add items to this order has ended.');
      const lines = await this.resolveLines(tx, input.items);
      const needed = await lockAndCheckStock(tx, lines, true);
      const subtotal = lines.reduce((s, l) => s + l.pricePaise * l.quantity, 0);
      const addition = (await tx.query<{ id: string }>(
        `INSERT INTO order_additions(order_id, status, idempotency_key, subtotal_paise) VALUES ($1,'confirmed',$2,$3) RETURNING id`, [orderId, idempotencyKey, subtotal])).rows[0]!;
      await this.insertItems(tx, orderId, addition.id, lines);
      await tx.query(`UPDATE orders SET subtotal_paise = subtotal_paise + $2, total_paise = total_paise + $2, updated_at = now() WHERE id=$1`, [orderId, subtotal]);
      await moveStock(tx, needed, { kind: 'reserve', orderId, actorId: customerId, scope: `addition:${addition.id}`, reason: 'Items added to order' });
      await this.recordPayment(tx, { orderId, additionId: addition.id, method: input.paymentMethod, amount: subtotal, key: `addition:${addition.id}` });
      await syncStockAlerts(tx, [...needed.keys()]);
    });
    return this.getOne({ view: 'customer', orderId, actorId: customerId });
  }

  async cancel(orderId: string, actor: { id: string | null; view: 'customer' | 'admin' | 'system' }, note?: string) {
    await this.db.tx(async (tx) => {
      const o = await tx.one<{ id: string; status: string; customer_id: string; order_number: number }>(
        `SELECT id, status, customer_id, order_number FROM orders WHERE id=$1 ${actor.view === 'customer' ? 'AND customer_id=$2' : actor.view === 'system' ? 'AND $2::uuid IS NULL' : 'AND $2::uuid IS NOT NULL'} FOR UPDATE`, [orderId, actor.id]);
      if (!o) throw notFound('Order not found.');
      if (o.status === 'cancelled') return;
      if (o.status === 'delivered') throw conflict('cannot_cancel', 'A delivered order cannot be cancelled.');
      // The timeout only cancels orders that are still unpaid: the payment may have arrived a moment ago.
      if (actor.view === 'system' && !(await this.awaitingPayment(tx, orderId))) return;
      if (actor.view === 'customer' && o.status === 'out_for_delivery') throw conflict('cannot_cancel', 'This order is already on its way. Please contact support.');
      const needed = await this.reservedFor(tx, orderId);
      await tx.query(`UPDATE orders SET status='cancelled', cancelled_at=now(), updated_at=now() WHERE id=$1`, [orderId]);
      await moveStock(tx, needed, { kind: 'release', orderId, actorId: actor.id, scope: `order:${orderId}`, reason: 'Order cancelled' });
      await this.history(tx, orderId, o.status, 'cancelled', actor.id, note);
      await tx.query(`UPDATE coupon_redemptions SET state='released' WHERE order_id=$1`, [orderId]);
      await tx.query(`UPDATE rider_assignments SET ended_at=now() WHERE order_id=$1 AND ended_at IS NULL`, [orderId]);
      // Money not yet collected is simply dropped; money already taken becomes a refund for the Super Admin to settle.
      await tx.query(`UPDATE payments SET status='failed', updated_at=now() WHERE order_id=$1 AND status='pending'`, [orderId]);
      await tx.query(
        `INSERT INTO refunds(payment_id, amount_paise, reason, status, idempotency_key)
         SELECT id, amount_paise, 'Order cancelled', 'pending', 'cancel:' || id FROM payments WHERE order_id=$1 AND status='paid' AND amount_paise > 0`, [orderId]);
      await notify(tx, {
        recipientId: o.customer_id, orderId, eventType: 'order_cancelled', dedupeKey: `order:${orderId}:cancelled`,
        title: `Order #${num(o.order_number)} cancelled`, body: 'Your order has been cancelled.', channels: ['push'],
      });
      await syncStockAlerts(tx, [...needed.keys()]);
    });
  }

  private async reservedFor(q: Queryable, orderId: string) {
    const rows = (await q.query<{ product_id: string; amount: number }>(
      `SELECT product_id, sum(stock_usage_per_item * quantity)::bigint AS amount FROM order_items WHERE order_id=$1 GROUP BY product_id`, [orderId])).rows;
    return new Map(rows.map((r) => [r.product_id, r.amount]));
  }

  // ---------- staff: assign, status, deliver ----------

  async assignRider(orderId: string, riderId: string, adminId: string) {
    await this.db.tx(async (tx) => {
      const o = await tx.one<{ status: string; order_number: number }>(`SELECT status, order_number FROM orders WHERE id=$1 FOR UPDATE`, [orderId]);
      if (!o) throw notFound('Order not found.');
      if (!ACTIVE.includes(o.status)) throw conflict('order_closed', 'This order is already delivered or cancelled.');
      const rider = await tx.one(
        `SELECT 1 FROM accounts a JOIN account_roles r ON r.account_id=a.id WHERE a.id=$1 AND a.active AND r.role_code='rider'`, [riderId]);
      if (!rider) throw badRequest('rider_invalid', 'Choose an active rider.');
      const current = await tx.one<{ rider_id: string }>(`SELECT rider_id FROM rider_assignments WHERE order_id=$1 AND ended_at IS NULL`, [orderId]);
      if (current?.rider_id === riderId) return;
      await tx.query(`UPDATE rider_assignments SET ended_at=now() WHERE order_id=$1 AND ended_at IS NULL`, [orderId]);
      const a = (await tx.query<{ id: string }>(`INSERT INTO rider_assignments(order_id, rider_id, assigned_by) VALUES ($1,$2,$3) RETURNING id`, [orderId, riderId, adminId])).rows[0]!;
      await notify(tx, {
        recipientId: riderId, orderId, eventType: 'order_assigned', dedupeKey: `assignment:${a.id}`,
        title: `New delivery: #${num(o.order_number)}`, body: 'An order has been assigned to you.', channels: ['push'],
      });
    });
  }

  /** Riders may only touch orders currently assigned to them; anything else looks like it does not exist. */
  private async lockForStaff(tx: Tx, orderId: string, actor: { id: string; view: 'admin' | 'rider' }) {
    const o = await tx.one<{ id: string; status: string; customer_id: string; order_number: number }>(
      `SELECT id, status, customer_id, order_number FROM orders WHERE id=$1 FOR UPDATE`, [orderId]);
    const a = o ? await tx.one<{ id: string; rider_id: string; rider_name: string }>(
      `SELECT ra.id, ra.rider_id, ac.display_name AS rider_name FROM rider_assignments ra JOIN accounts ac ON ac.id=ra.rider_id
        WHERE ra.order_id=$1 AND ra.ended_at IS NULL`, [orderId]) : undefined;
    if (!o || (actor.view === 'rider' && a?.rider_id !== actor.id)) throw notFound('Order not found.');
    return { order: o, assignment: a };
  }

  private async awaitingPayment(q: Queryable, orderId: string) {
    return (await q.query(`SELECT 1 FROM payments WHERE order_id=$1 AND provider='razorpay' AND status='pending' LIMIT 1`, [orderId])).rows.length > 0;
  }

  /** An online order leaves the shop only after its money has arrived; the rider collects nothing for it. */
  private async requirePaid(q: Queryable, orderId: string) {
    if (await this.awaitingPayment(q, orderId)) throw conflict('payment_pending', 'The customer has not finished the online payment yet. The order can be packed once it is paid.');
  }

  async markPacked(orderId: string, adminId: string) {
    await this.db.tx(async (tx) => {
      const { order } = await this.lockForStaff(tx, orderId, { id: adminId, view: 'admin' });
      if (order.status === 'packed') return;
      if (order.status !== 'placed') throw conflict('invalid_status', 'Only a newly placed order can be marked packed.');
      await this.requirePaid(tx, orderId);
      await tx.query(`UPDATE orders SET status='packed', updated_at=now() WHERE id=$1`, [orderId]);
      await this.history(tx, orderId, 'placed', 'packed', adminId);
    });
  }

  async markOutForDelivery(orderId: string, actor: { id: string; view: 'admin' | 'rider' }) {
    await this.db.tx(async (tx) => {
      const { order, assignment } = await this.lockForStaff(tx, orderId, actor);
      if (order.status === 'out_for_delivery') return;
      if (!['placed', 'packed'].includes(order.status)) throw conflict('invalid_status', 'This order cannot go out for delivery.');
      if (!assignment) throw conflict('rider_required', 'Assign a rider before sending the order out.');
      await this.requirePaid(tx, orderId);
      await tx.query(`UPDATE orders SET status='out_for_delivery', updated_at=now() WHERE id=$1`, [orderId]);
      await this.history(tx, orderId, order.status, 'out_for_delivery', actor.id);
      await notify(tx, {
        recipientId: order.customer_id, orderId, eventType: 'out_for_delivery', dedupeKey: `order:${orderId}:out_for_delivery`,
        title: `Order #${num(order.order_number)} is out for delivery`,
        body: `${assignment.rider_name || 'Your rider'} is on the way with your order.`, channels: ['push', 'whatsapp'],
      });
    });
  }

  /** Delivery needs a photo: the picture is stored privately on the order, then the order is closed. */
  async deliver(orderId: string, actor: { id: string; view: 'admin' | 'rider' }, photo: Buffer | undefined, note?: string) {
    const kind = photo ? sniffImage(photo) : null;
    if (!photo || !kind) throw badRequest('photo_required', 'Take a clear delivery photo (JPG, PNG or WebP) to complete the delivery.');
    const key = `delivery-proofs/${orderId}/${randomUUID()}.${kind.ext}`;
    await this.storage.put('private', key, photo, kind.mime);
    try {
      await this.db.tx(async (tx) => {
        const { order, assignment } = await this.lockForStaff(tx, orderId, actor);
        if (order.status !== 'out_for_delivery' || !assignment) throw conflict('invalid_status', 'Only an order that is out for delivery can be marked delivered.');
        const media = (await tx.query<{ id: string }>(
          `INSERT INTO media_assets(storage_key, mime_type, bytes, visibility, purpose, uploaded_by) VALUES ($1,$2,$3,'private','delivery_proof',$4) RETURNING id`,
          [key, kind.mime, photo.length, actor.id])).rows[0]!;
        await tx.query(`INSERT INTO delivery_proofs(order_id, assignment_id, rider_id, photo_id, delivered_at, note) VALUES ($1,$2,$3,$4,now(),$5)`,
          [orderId, assignment.id, assignment.rider_id, media.id, note ?? null]);
        await tx.query(`UPDATE orders SET status='delivered', delivered_at=now(), updated_at=now() WHERE id=$1`, [orderId]);
        await moveStock(tx, await this.reservedFor(tx, orderId), { kind: 'sale', orderId, actorId: actor.id, scope: `order:${orderId}`, reason: 'Order delivered' });
        await tx.query(`UPDATE payments SET status='paid', updated_at=now() WHERE order_id=$1 AND method='cod' AND status='pending'`, [orderId]);
        await this.history(tx, orderId, 'out_for_delivery', 'delivered', actor.id, note);
        await notify(tx, {
          recipientId: order.customer_id, orderId, eventType: 'delivered', dedupeKey: `order:${orderId}:delivered`,
          title: `Order #${num(order.order_number)} has been delivered`, body: 'Your order has been delivered. Enjoy your fresh groceries!',
          channels: ['push', 'whatsapp'],
        });
      });
    } catch (e) {
      await this.storage.remove('private', key).catch(() => undefined);
      throw e;
    }
  }

  /** The delivery photo, for the Super Admin or the rider who delivered that order; never a public link. */
  async deliveryPhoto(orderId: string, actor: { id: string; view: 'admin' | 'rider' }) {
    const p = await this.db.one<{ storage_key: string; mime_type: string }>(
      `SELECT m.storage_key, m.mime_type FROM delivery_proofs d JOIN media_assets m ON m.id=d.photo_id
        WHERE d.order_id=$1 AND ($2::boolean OR d.rider_id=$3) ORDER BY d.uploaded_at DESC LIMIT 1`, [orderId, actor.view === 'admin', actor.id]);
    if (!p) throw notFound('No delivery photo for this order.');
    return { stream: await this.storage.read('private', p.storage_key), mimeType: p.mime_type };
  }

  // ---------- reading orders ----------

  async list(f: { view: OrderView; actorId: string; status?: string; limit: number; offset: number }) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (f.view === 'customer') { params.push(f.actorId); where.push(`o.customer_id = $${params.length}`); }
    if (f.view === 'rider') {
      params.push(f.actorId);
      where.push(`EXISTS (SELECT 1 FROM rider_assignments ra WHERE ra.order_id=o.id AND ra.rider_id=$${params.length} AND ra.ended_at IS NULL)`);
      where.push(f.status === 'delivered' ? `o.status = 'delivered'` : `o.status IN ('placed','packed','out_for_delivery')`);
    } else if (f.status) { params.push(f.status); where.push(`o.status = $${params.length}::order_status`); }
    return this.load(f.view, where, params, f.limit, f.offset);
  }

  async getOne(f: { view: OrderView; orderId: string; actorId: string }) {
    const where = ['o.id = $1'];
    const params: unknown[] = [f.orderId];
    if (f.view === 'customer') { params.push(f.actorId); where.push('o.customer_id = $2'); }
    if (f.view === 'rider') { params.push(f.actorId); where.push(`EXISTS (SELECT 1 FROM rider_assignments ra WHERE ra.order_id=o.id AND ra.rider_id=$2 AND ra.ended_at IS NULL)`); }
    const [order] = await this.load(f.view, where, params, 1, 0);
    if (!order) throw notFound('Order not found.');
    return order;
  }

  private async load(view: OrderView, where: string[], params: unknown[], limit: number, offset: number) {
    const rows = (await this.db.query(
      `SELECT o.id, o.order_number, o.status, o.placed_at, o.add_items_until, o.delivered_at, o.cancelled_at, o.address_snapshot,
              o.subtotal_paise, o.delivery_fee_paise, o.discount_paise, o.total_paise, cp.code AS coupon_code,
              can_add_items(o.placed_at, o.add_items_until, o.status, now()) AS can_add,
              cu.id AS customer_id, cu.display_name AS customer_name, cu.phone_e164 AS customer_phone,
              ra.rider_id, rd.display_name AS rider_name, rd.phone_e164 AS rider_phone,
              EXISTS (SELECT 1 FROM delivery_proofs d WHERE d.order_id=o.id) AS has_photo,
              (SELECT json_agg(json_build_object('id', i.id, 'productId', i.product_id, 'productSlug', p.slug, 'variantId', i.variant_id,
                        'name', i.product_name, 'variantLabel', i.variant_label, 'unitPricePaise', i.unit_price_paise,
                        'unitMrpPaise', i.unit_mrp_paise, 'quantity', i.quantity, 'addedLater', i.addition_id IS NOT NULL,
                        'imageKey', (SELECT m.storage_key FROM product_images pi JOIN media_assets m ON m.id=pi.media_id
                                      WHERE pi.product_id=i.product_id ORDER BY pi.sort_order LIMIT 1)) ORDER BY i.addition_id NULLS FIRST, i.product_name)
                 FROM order_items i JOIN products p ON p.id=i.product_id WHERE i.order_id=o.id) AS items,
              (SELECT json_agg(json_build_object('status', h.to_status, 'at', h.changed_at) ORDER BY h.changed_at) FROM order_status_history h WHERE h.order_id=o.id) AS timeline,
              (SELECT json_agg(json_build_object('method', pm.method, 'status', pm.status, 'amountPaise', pm.amount_paise, 'forAddedItems', pm.addition_id IS NOT NULL) ORDER BY pm.created_at)
                 FROM payments pm WHERE pm.order_id=o.id) AS payments
         FROM orders o JOIN accounts cu ON cu.id=o.customer_id LEFT JOIN coupons cp ON cp.id=o.coupon_id
         LEFT JOIN rider_assignments ra ON ra.order_id=o.id AND ra.ended_at IS NULL LEFT JOIN accounts rd ON rd.id=ra.rider_id
        WHERE ${where.join(' AND ') || 'true'} ORDER BY o.placed_at DESC LIMIT ${Number(limit)} OFFSET ${Number(offset)}`, params)).rows;
    return rows.map((o) => {
      const payments: { method: string; status: string; amountPaise: number; forAddedItems: boolean }[] = o.payments ?? [];
      const dueOnDelivery = payments.filter((p) => p.method === 'cod' && p.status === 'pending').reduce((s, p) => s + p.amountPaise, 0);
      const items = (o.items ?? []).map(({ imageKey, ...i }: { imageKey: string | null }) => ({ ...i, image: this.catalogue.url(imageKey) }));
      const base = {
        id: o.id, number: num(o.order_number), status: o.status, placedAt: o.placed_at, deliveredAt: o.delivered_at, cancelledAt: o.cancelled_at,
        address: o.address_snapshot, items, dueOnDeliveryPaise: dueOnDelivery,
      };
      // A rider gets only what the delivery needs: no bill breakdown, coupons, payment history or customer account.
      if (view === 'rider') return { ...base, totalPaise: o.total_paise, hasDeliveryPhoto: o.has_photo };
      const full = {
        ...base, addItemsUntil: o.add_items_until, canAddItems: o.can_add,
        bill: { subtotalPaise: o.subtotal_paise, deliveryFeePaise: o.delivery_fee_paise, discountPaise: o.discount_paise, totalPaise: o.total_paise, couponCode: o.coupon_code },
        payments, timeline: o.timeline ?? [],
        rider: o.rider_id && (view === 'admin' || ['out_for_delivery', 'delivered'].includes(o.status)) ? { name: o.rider_name, phone: o.rider_phone } : null,
      };
      if (view === 'customer') return full;
      return { ...full, customer: { id: o.customer_id, name: o.customer_name, phone: o.customer_phone }, riderId: o.rider_id, hasDeliveryPhoto: o.has_photo };
    });
  }
}
export { ApiError, forbidden };
