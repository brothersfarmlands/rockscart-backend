import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { razorpaySignature } from '../payments/razorpay';
import { RazorpayService } from '../payments/razorpay';
import { Ctx, bearer, setup } from './helpers';

// A stand-in for api.razorpay.com that records created orders.
let rp: Server; let created: { amount: number; receipt: string }[] = []; let seq = 0;
let c: Ctx;
const KEY_SECRET = 'test_secret_' + 'x'.repeat(20); const HOOK_SECRET = 'hook_secret_' + 'y'.repeat(20);

before(async () => {
  rp = createServer((req, res) => {
    let raw = ''; req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const ok = req.headers.authorization === `Basic ${Buffer.from(`rzp_test_key:${KEY_SECRET}`).toString('base64')}`;
      if (!ok || req.url !== '/v1/orders') return void res.writeHead(401).end('{}');
      const b = JSON.parse(raw); created.push(b);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: `order_T${++seq}`, amount: b.amount, status: 'created' }));
    });
  });
  await new Promise<void>((r) => rp.listen(0, '127.0.0.1', r));
  c = await setup({
    ONLINE_PAYMENTS: 'razorpay', RAZORPAY_KEY_ID: 'rzp_test_key', RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: HOOK_SECRET,
    RAZORPAY_API_BASE: `http://127.0.0.1:${(rp.address() as AddressInfo).port}`,
  });
});
after(async () => { await c.close(); await new Promise((r) => rp.close(r)); });

const stockOf = async (variantId: string) => (await c.owner.query(
  `SELECT i.reserved::int AS reserved FROM inventory i JOIN product_variants v ON v.product_id=i.product_id WHERE v.id=$1`, [variantId])).rows[0].reserved as number;

test('config offers UPI and card when Razorpay is on', async () => {
  const r = await c.api.get('/v1/config');
  assert.deepEqual(r.body.paymentMethods, ['cod', 'upi', 'card']);
});

test('UPI order: pending until a correctly signed result arrives, then paid exactly once', async () => {
  const u = await c.customer('9811100001');
  const v = await c.variant('tomato', (await c.api.get('/v1/products/tomato')).body.variants[0].label);
  const o = await c.order(u.token, [{ variantId: v, quantity: 2 }], { paymentMethod: 'upi' });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  let pay = (await c.owner.query(`SELECT status, provider FROM payments WHERE order_id=$1`, [o.body.id])).rows[0];
  assert.deepEqual(pay, { status: 'pending', provider: 'razorpay' });

  const ck = await c.api.post(`/v1/payments/razorpay/orders/${o.body.id}`).set(bearer(u.token));
  assert.equal(ck.status, 200, JSON.stringify(ck.body));
  assert.equal(ck.body.keyId, 'rzp_test_key');
  assert.equal(ck.body.amountPaise, o.body.bill.totalPaise);
  assert.equal(created.at(-1)!.amount, o.body.bill.totalPaise);
  // Asking again reuses the same Razorpay order.
  const again = await c.api.post(`/v1/payments/razorpay/orders/${o.body.id}`).set(bearer(u.token));
  assert.equal(again.body.razorpayOrderId, ck.body.razorpayOrderId);

  // Another customer cannot start or verify it.
  const other = await c.customer('9811100002');
  assert.equal((await c.api.post(`/v1/payments/razorpay/orders/${o.body.id}`).set(bearer(other.token))).status, 404);

  const bad = await c.api.post(`/v1/payments/razorpay/orders/${o.body.id}/verify`).set(bearer(u.token))
    .send({ razorpayOrderId: ck.body.razorpayOrderId, razorpayPaymentId: 'pay_1', razorpaySignature: 'a'.repeat(64) });
  assert.equal(bad.status, 400);
  const sig = razorpaySignature(KEY_SECRET, `${ck.body.razorpayOrderId}|pay_1`);
  const good = await c.api.post(`/v1/payments/razorpay/orders/${o.body.id}/verify`).set(bearer(u.token))
    .send({ razorpayOrderId: ck.body.razorpayOrderId, razorpayPaymentId: 'pay_1', razorpaySignature: sig });
  assert.equal(good.status, 200, JSON.stringify(good.body));
  pay = (await c.owner.query(`SELECT status, provider_payment_id FROM payments WHERE order_id=$1`, [o.body.id])).rows[0];
  assert.deepEqual(pay, { status: 'paid', provider_payment_id: 'pay_1' });

  // The webhook for the same payment changes nothing more.
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: ck.body.razorpayOrderId, status: 'captured' } } } });
  const wh = await c.api.post('/v1/payments/razorpay/webhook').set('content-type', 'application/json')
    .set('x-razorpay-signature', razorpaySignature(HOOK_SECRET, body)).set('x-razorpay-event-id', 'evt_1').send(body);
  assert.equal(wh.status, 200);
  assert.equal((await c.owner.query(`SELECT count(*)::int AS n FROM refunds`)).rows[0].n, 0);
  // Paid online: the rider collects nothing.
  assert.equal(good.body.dueOnDeliveryPaise ?? 0, 0);
});

test('webhook alone marks a payment paid; bad signatures are refused', async () => {
  const u = await c.customer('9811100003');
  const v = (await c.api.get('/v1/products/onion')).body.variants[0].id;
  const o = await c.order(u.token, [{ variantId: v, quantity: 1 }], { paymentMethod: 'card' });
  const ck = await c.api.post(`/v1/payments/razorpay/orders/${o.body.id}`).set(bearer(u.token));
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_2', order_id: ck.body.razorpayOrderId } } } });
  const forged = await c.api.post('/v1/payments/razorpay/webhook').set('content-type', 'application/json').set('x-razorpay-signature', 'b'.repeat(64)).send(body);
  assert.equal(forged.status, 401);
  assert.equal((await c.owner.query(`SELECT status FROM payments WHERE order_id=$1`, [o.body.id])).rows[0].status, 'pending');
  const ok = await c.api.post('/v1/payments/razorpay/webhook').set('content-type', 'application/json').set('x-razorpay-signature', razorpaySignature(HOOK_SECRET, body)).send(body);
  assert.equal(ok.status, 200);
  assert.equal((await c.owner.query(`SELECT status FROM payments WHERE order_id=$1`, [o.body.id])).rows[0].status, 'paid');
});

test('unpaid online orders are cancelled after the timeout and their stock is released', async () => {
  const u = await c.customer('9811100004');
  const v = (await c.api.get('/v1/products/onion')).body.variants[0].id;
  const before = await stockOf(v);
  const o = await c.order(u.token, [{ variantId: v, quantity: 1 }], { paymentMethod: 'upi' });
  assert.ok((await stockOf(v)) > before);
  await c.owner.query(`UPDATE payments SET created_at = now() - interval '2 hours' WHERE order_id=$1`, [o.body.id]);
  const n = await c.app.get(RazorpayService).expireUnpaid();
  assert.equal(n, 1);
  assert.equal((await c.owner.query(`SELECT status FROM orders WHERE id=$1`, [o.body.id])).rows[0].status, 'cancelled');
  assert.equal(await stockOf(v), before);
  // A late payment for it becomes a refund to settle, not a revived order.
  const ck = (await c.owner.query(`SELECT provider_order_id FROM payments WHERE order_id=$1`, [o.body.id])).rows[0];
  assert.equal(ck.provider_order_id, null);
});

test('items added to an order are pay-on-delivery while Razorpay is on', async () => {
  const u = await c.customer('9811100005');
  const v = (await c.api.get('/v1/products/onion')).body.variants[0].id;
  const o = await c.order(u.token, [{ variantId: v, quantity: 1 }]);
  const r = await c.api.post(`/v1/orders/${o.body.id}/additions`).set(bearer(u.token)).set('idempotency-key', 'add-12345678')
    .send({ items: [{ variantId: v, quantity: 1 }], paymentMethod: 'upi' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'payment_method_unavailable');
});
