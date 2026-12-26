import { Body, Controller, Headers, HttpCode, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Param, Post, Req } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Actor, ApiError, CurrentActor, Public, Roles, badRequest, conflict, idParam, notFound, parse, unauthorized } from '../common/http';
import { CONFIG, Config } from '../config';
import { Db, Queryable } from '../db';
import { notifyAdmins } from '../notify/notify';
import { OrdersService } from '../orders/orders.service';

/**
 * Razorpay (UPI / cards / netbanking) for new orders.
 * 1. Checkout creates the order with stock reserved and a 'pending' razorpay payment (orders.service).
 * 2. POST /v1/payments/razorpay/orders/:orderId creates (or reuses) the Razorpay order and returns what the app's checkout needs.
 * 3. The app sends back the signed result to /verify; Razorpay also calls /webhook. Either one marks the payment paid, once.
 *    Items added to an order later are paid the same way, with a payment of their own.
 * 4. Orders left unpaid for PAYMENT_TIMEOUT_MINUTES are cancelled and their stock released.
 * 5. When the Super Admin cancels a paid order, the refund (less any deductions) is sent back to the same payment.
 */

const safeEqualHex = (a: string, b: string) => {
  const x = Buffer.from(a, 'utf8'); const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
};
export const razorpaySignature = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest('hex');

interface PaymentRow { id: string; order_id: string; status: string; amount_paise: number; provider_order_id: string | null; order_number: number; order_status: string }

@Injectable()
export class RazorpayService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Razorpay');
  private timer?: NodeJS.Timeout;
  constructor(private readonly db: Db, private readonly orders: OrdersService, @Inject(CONFIG) private readonly config: Config) {}

  private get rp() {
    if (!this.config.razorpay) throw badRequest('payment_method_unavailable', 'Online payment is not available yet.');
    return this.config.razorpay;
  }

  onModuleInit() {
    if (!this.config.razorpay || this.config.env === 'test' || !this.config.worker.enabled) return;
    this.timer = setInterval(() => void this.expireUnpaid().catch((e) => this.log.error(e instanceof Error ? e.message : String(e))), 60_000);
    this.timer.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** The payment the customer should make now: the order itself first, then items waiting to be added to it. */
  private pendingPayment(q: Queryable, orderId: string, customerId: string) {
    return q.query<PaymentRow>(
      `SELECT p.id, p.order_id, p.status, p.amount_paise::int AS amount_paise, p.provider_order_id, o.order_number, o.status AS order_status
         FROM payments p JOIN orders o ON o.id=p.order_id
        WHERE p.order_id=$1 AND p.provider='razorpay' AND o.customer_id=$2
        ORDER BY (p.status='pending') DESC, p.addition_id IS NOT NULL, p.created_at DESC LIMIT 1`, [orderId, customerId]).then((r) => r.rows[0]);
  }

  /** Creates the Razorpay order once per payment and returns the values the Razorpay checkout needs. */
  async checkout(customerId: string, orderId: string) {
    const rp = this.rp;
    const p = await this.pendingPayment(this.db, orderId, customerId);
    if (!p) throw notFound('No online payment for this order.');
    if (p.status === 'paid') throw conflict('already_paid', 'This order is already paid.');
    if (p.status !== 'pending' || p.order_status === 'cancelled') throw conflict('payment_closed', 'This order can no longer be paid.');
    let providerOrderId = p.provider_order_id;
    if (!providerOrderId) {
      const res = await fetch(`${rp.apiBase}/v1/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${rp.keyId}:${rp.keySecret}`).toString('base64')}` },
        body: JSON.stringify({ amount: p.amount_paise, currency: 'INR', receipt: `Order ${p.order_number}`, notes: { order_id: orderId, payment_id: p.id } }),
        signal: AbortSignal.timeout(15_000),
      }).catch(() => null);
      const body = res && res.ok ? ((await res.json()) as { id?: string }) : null;
      if (!body?.id) throw new ApiError(502, 'payment_provider_error', 'Could not start the payment. Please try again.');
      // Two taps at once: keep whichever Razorpay order was stored first.
      const saved = await this.db.one<{ provider_order_id: string }>(
        `UPDATE payments SET provider_order_id=COALESCE(provider_order_id, $2), updated_at=now() WHERE id=$1 RETURNING provider_order_id`, [p.id, body.id]);
      providerOrderId = saved!.provider_order_id;
    }
    return { provider: 'razorpay', keyId: rp.keyId, razorpayOrderId: providerOrderId, amountPaise: p.amount_paise, currency: 'INR', orderNumber: String(p.order_number) };
  }

  /** The app's signed success result: order_id|payment_id signed with the key secret. */
  async verify(customerId: string, orderId: string, b: { razorpayOrderId: string; razorpayPaymentId: string; razorpaySignature: string }) {
    const rp = this.rp;
    const p = await this.db.one(
      `SELECT 1 FROM payments p JOIN orders o ON o.id=p.order_id WHERE p.order_id=$1 AND o.customer_id=$2 AND p.provider='razorpay' AND p.provider_order_id=$3`,
      [orderId, customerId, b.razorpayOrderId]);
    if (!p) throw notFound('Payment not found.');
    const expected = razorpaySignature(rp.keySecret, `${b.razorpayOrderId}|${b.razorpayPaymentId}`);
    if (!safeEqualHex(expected, b.razorpaySignature)) throw badRequest('payment_signature_invalid', 'We could not confirm this payment. If money was taken it will be refunded automatically.');
    await this.markPaid(b.razorpayOrderId, b.razorpayPaymentId, `verify:${b.razorpayPaymentId}`, 'checkout.verified');
    return this.orders.getOne({ view: 'customer', orderId, actorId: customerId });
  }

  /** Razorpay's server-to-server events, signed with the webhook secret over the raw body. */
  async webhook(raw: Buffer | undefined, signature: string | undefined, eventId: string | undefined) {
    const secret = this.config.razorpay?.webhookSecret;
    if (!secret || !raw || !signature) throw unauthorized('Invalid webhook.');
    if (!safeEqualHex(razorpaySignature(secret, raw.toString('utf8')), signature)) throw unauthorized('Invalid webhook.');
    const evt = JSON.parse(raw.toString('utf8')) as { event?: string; payload?: { payment?: { entity?: { id?: string; order_id?: string; status?: string } }; refund?: { entity?: { id?: string } } } };
    if (evt.event === 'refund.failed' && evt.payload?.refund?.entity?.id) await this.refundFailed(evt.payload.refund.entity.id);
    const pay = evt.payload?.payment?.entity;
    if (!pay?.id || !pay.order_id) return { ok: true };
    const key = eventId ? `webhook:${eventId}` : `webhook:${evt.event}:${pay.id}`;
    if (evt.event === 'payment.captured' || evt.event === 'order.paid') await this.markPaid(pay.order_id, pay.id, key, evt.event);
    else await this.recordEvent(this.db, pay.order_id, key, evt.event ?? 'unknown');
    return { ok: true };
  }

  private async recordEvent(q: Queryable, providerOrderId: string, key: string, type: string) {
    await q.query(
      `INSERT INTO payment_events(provider, provider_event_id, payment_id, event_type, processed_at)
       SELECT 'razorpay', $2, id, $3, now() FROM payments WHERE provider='razorpay' AND provider_order_id=$1
       ON CONFLICT (provider, provider_event_id) DO NOTHING`, [providerOrderId, key, type.slice(0, 100)]);
  }

  /** Applies a confirmed payment exactly once. A payment for an order that was cancelled meanwhile becomes a refund to settle. */
  private async markPaid(providerOrderId: string, providerPaymentId: string, eventKey: string, type: string) {
    await this.db.tx(async (tx) => {
      // The order row first, as cancelling does, so a payment and a cancellation at the same moment see each other.
      await tx.query(`SELECT 1 FROM orders WHERE id = (SELECT order_id FROM payments WHERE provider='razorpay' AND provider_order_id=$1 LIMIT 1) FOR UPDATE`, [providerOrderId]);
      const p = (await tx.query<{ id: string; order_id: string; status: string; amount_paise: number; order_status: string; addition_id: string | null }>(
        `SELECT p.id, p.order_id, p.addition_id, p.status, p.amount_paise::int AS amount_paise, o.status AS order_status
           FROM payments p JOIN orders o ON o.id=p.order_id WHERE p.provider='razorpay' AND p.provider_order_id=$1 FOR UPDATE OF p`, [providerOrderId])).rows[0];
      if (!p) return;
      await this.recordEvent(tx, providerOrderId, eventKey, type);
      // Razorpay repeats its events; one that arrives after the refund was settled must not start a second refund.
      if (['paid', 'refunded', 'partially_refunded'].includes(p.status)) return;
      await tx.query(`UPDATE payments SET status='paid', provider_payment_id=$2, updated_at=now() WHERE id=$1`, [p.id, providerPaymentId]);
      const joined = p.order_status !== 'cancelled' && (!p.addition_id || (await this.orders.confirmAddition(tx, p.addition_id)));
      if (!joined) {
        await tx.query(
          `INSERT INTO refunds(payment_id, amount_paise, reason, status, idempotency_key) VALUES ($1,$2,$4,'pending',$3)
           ON CONFLICT DO NOTHING`, [p.id, p.amount_paise, `late:${p.id}`, p.order_status === 'cancelled' ? 'Paid after the order was cancelled' : 'Added items were paid too late']);
      }
    });
  }

  /** Cancels orders whose online payment never arrived, releasing their stock and coupon. */
  async expireUnpaid(): Promise<number> {
    const minutes = this.config.razorpay?.paymentTimeoutMinutes ?? 30;
    const rows = (await this.db.query<{ order_id: string }>(
      `SELECT p.order_id FROM payments p JOIN orders o ON o.id=p.order_id
        WHERE p.provider='razorpay' AND p.status='pending' AND p.addition_id IS NULL AND o.status='placed'
          AND p.created_at < now() - make_interval(mins => $1) LIMIT 50`, [minutes])).rows;
    for (const r of rows) await this.orders.cancel(r.order_id, { id: null, view: 'system' }, { note: 'Online payment not completed' });
    const added = (await this.db.query<{ order_id: string }>(
      `SELECT DISTINCT order_id FROM order_additions WHERE status='pending' AND requested_at < now() - make_interval(mins => $1) LIMIT 50`, [minutes])).rows;
    for (const a of added) await this.orders.expireAdditions(a.order_id);
    return rows.length + added.length;
  }

  /**
   * Sends one pending refund back to the customer's payment. The refund's own id is the idempotency key, so asking
   * Razorpay again after a lost answer finds the first refund instead of paying twice.
   */
  async sendRefund(refundId: string): Promise<void> {
    const r = await this.db.one<{ amount: number; payment: string | null; provider: string }>(
      `UPDATE refunds r SET sending_until = now() + interval '1 minute' FROM payments p
        WHERE r.id=$1 AND p.id=r.payment_id AND r.status='pending' AND (r.sending_until IS NULL OR r.sending_until < now())
        RETURNING r.amount_paise::int AS amount, p.provider_payment_id AS payment, p.provider`, [refundId]);
    if (!r) throw conflict('refund_not_pending', 'This refund is already sent or is being sent right now.');
    if (r.provider === 'demo') return void (await this.db.tx((tx) => this.finishRefund(tx, refundId, null)));
    try {
      if (r.provider !== 'razorpay' || !r.payment) throw badRequest('refund_by_hand', 'This payment was not made through Razorpay. Refund it by hand, then mark it as paid.');
      const rp = this.rp;
      const res = await fetch(`${rp.apiBase}/v1/payments/${encodeURIComponent(r.payment)}/refund`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${rp.keyId}:${rp.keySecret}`).toString('base64')}`,
          'x-refund-idempotency': refundId,
        },
        body: JSON.stringify({ amount: r.amount, speed: 'normal', notes: { refund_id: refundId } }),
        signal: AbortSignal.timeout(15_000),
      }).catch(() => null);
      const out = (await res?.json().catch(() => null)) as { id?: string; status?: string; error?: { description?: string } } | null;
      if (!res?.ok || !out?.id || out.status === 'failed') {
        this.log.warn(`Refund ${refundId} was not accepted (${res?.status ?? 'no answer'}): ${out?.error?.description ?? out?.status ?? ''}`);
        throw new ApiError(502, 'refund_failed', 'Razorpay did not accept the refund. Please check your Razorpay balance and try again.');
      }
      await this.db.tx((tx) => this.finishRefund(tx, refundId, out.id!));
    } finally {
      await this.db.query(`UPDATE refunds SET sending_until=NULL WHERE id=$1`, [refundId]);
    }
  }

  async finishRefund(tx: Queryable, refundId: string, providerRefundId: string | null) {
    await tx.query(`UPDATE refunds SET status='succeeded', provider_refund_id=$2 WHERE id=$1`, [refundId, providerRefundId]);
    await tx.query(
      `UPDATE payments p SET status=(CASE WHEN r.amount_paise >= p.amount_paise THEN 'refunded' ELSE 'partially_refunded' END)::rockscart.payment_status, updated_at=now()
         FROM refunds r WHERE r.id=$1 AND p.id=r.payment_id`, [refundId]);
  }

  /** Razorpay accepted a refund but the bank turned it down: the Super Admin has to pay it another way. */
  private async refundFailed(providerRefundId: string) {
    await this.db.tx(async (tx) => {
      const r = await tx.one<{ id: string; order_id: string; order_number: number }>(
        `UPDATE refunds r SET status='failed' FROM payments p JOIN orders o ON o.id=p.order_id
          WHERE r.provider_refund_id=$1 AND r.status='succeeded' AND p.id=r.payment_id RETURNING r.id, o.id AS order_id, o.order_number`, [providerRefundId]);
      if (!r) return;
      await notifyAdmins(tx, {
        orderId: r.order_id, eventType: 'refund_failed', dedupeKey: `refund_failed:${r.id}`,
        title: `Order #${r.order_number}: refund failed`, body: `Razorpay could not complete the refund for order #${r.order_number}. Please refund the customer another way.`,
      });
    });
  }
}

const verifyBody = z.strictObject({
  razorpayOrderId: z.string().min(1).max(100), razorpayPaymentId: z.string().min(1).max(100), razorpaySignature: z.string().regex(/^[a-f0-9]{64}$/),
});

@Controller('v1/payments/razorpay')
export class RazorpayController {
  constructor(private readonly rp: RazorpayService) {}

  @Roles('customer') @Post('orders/:orderId') @HttpCode(200)
  checkout(@CurrentActor() a: Actor, @Param('orderId') orderId: string) {
    return this.rp.checkout(a.id, idParam(orderId));
  }

  @Roles('customer') @Post('orders/:orderId/verify') @HttpCode(200)
  verify(@CurrentActor() a: Actor, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.rp.verify(a.id, idParam(orderId), parse(verifyBody, body));
  }

  @Public() @Post('webhook') @HttpCode(200)
  webhook(@Req() req: { rawBody?: Buffer }, @Headers('x-razorpay-signature') sig?: string, @Headers('x-razorpay-event-id') eventId?: string) {
    return this.rp.webhook(req.rawBody, sig, eventId);
  }
}
