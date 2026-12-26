import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { OrdersService } from '../orders/orders.service';
import { razorpaySignature } from '../payments/razorpay';
import { RazorpayService } from '../payments/razorpay';
import { Ctx, bearer, setup } from './helpers';

// A stand-in for api.razorpay.com that records created orders.
let rp: Server; let created: { amount: number; receipt: string }[] = []; let seq = 0;
let refunded: { payment: string; amount: number; key: string }[] = []; let refundsDown = false;
let c: Ctx;
const KEY_SECRET = 'test_secret_' + 'x'.repeat(20); const HOOK_SECRET = 'hook_secret_' + 'y'.repeat(20);

before(async () => {
  rp = createServer((req, res) => {
    let raw = ''; req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const ok = req.headers.authorization === `Basic ${Buffer.from(`rzp_test_key:${KEY_SECRET}`).toString('base64')}`;
      const pay = /^\/v1\/payments\/(\w+)\/refund$/.exec(req.url ?? '')?.[1];
      if (ok && pay) {
        if (refundsDown) return void res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"description":"Insufficient balance"}}');
        const key = String(req.headers['x-refund-idempotency']);
        if (!refunded.some((r) => r.key === key)) refunded.push({ payment: pay, amount: JSON.parse(raw).amount, key });
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: `rfnd_${key.slice(0, 8)}`, status: 'processed' }));
      }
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
  assert.deepEqual(r.body.paymentMethods, ['upi', 'card']);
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

const hook = (event: string, payment: string, order: string, id: string) => {
  const body = JSON.stringify({ event, payload: { payment: { entity: { id: payment, order_id: order } } } });
  return c.api.post('/v1/payments/razorpay/webhook').set('content-type', 'application/json')
    .set('x-razorpay-signature', razorpaySignature(HOOK_SECRET, body)).set('x-razorpay-event-id', id).send(body);
};

test('an online order cannot be packed or sent out until it is paid', async () => {
  const u = await c.customer('9811100006'); const admin = bearer(await c.admin());
  const v = (await c.api.get('/v1/products/onion')).body.variants[0].id;
  const o = await c.order(u.token, [{ variantId: v, quantity: 1 }], { paymentMethod: 'upi' });
  const rider = (await c.api.post('/v1/admin/riders').set(admin).send({ name: 'Ravi', email: 'pay-rider@rockscart.test', password: 'rider-password-1' })).body;
  for (const step of ['pack', 'assign']) {
    const r = await c.api.post(`/v1/admin/orders/${o.body.id}/${step}`).set(admin).send(step === 'assign' ? { riderId: rider.id } : {});
    assert.deepEqual([r.status, r.body.error.code], [409, 'payment_pending'], step);
  }
  const ck = await c.api.post(`/v1/payments/razorpay/orders/${o.body.id}`).set(bearer(u.token));
  assert.equal((await hook('payment.captured', 'pay_6', ck.body.razorpayOrderId, 'evt_6')).status, 200);
  assert.equal((await c.api.post(`/v1/admin/orders/${o.body.id}/pack`).set(admin)).status, 200);
});

test('a repeated payment event after a settled refund does not create a second refund', async () => {
  const u = await c.customer('9811100007'); const admin = bearer(await c.admin());
  const v = (await c.api.get('/v1/products/onion')).body.variants[0].id;
  const o = await c.order(u.token, [{ variantId: v, quantity: 1 }], { paymentMethod: 'upi' });
  const ck = await c.api.post(`/v1/payments/razorpay/orders/${o.body.id}`).set(bearer(u.token));
  await hook('payment.captured', 'pay_7', ck.body.razorpayOrderId, 'evt_7a');
  await c.api.post(`/v1/admin/orders/${o.body.id}/cancel`).set(bearer(await c.admin())).send({});
  const refunds = () => c.owner.query(`SELECT r.id, p.status FROM refunds r JOIN payments p ON p.id=r.payment_id WHERE p.order_id=$1`, [o.body.id]).then((r) => r.rows);
  assert.deepEqual(refunded.filter((r) => r.payment === 'pay_7').map((r) => r.amount), [o.body.bill.totalPaise], 'the refund goes out with the cancellation');
  assert.equal((await c.api.post(`/v1/admin/refunds/${(await refunds())[0].id}/send`).set(admin)).status, 409, 'and cannot be sent again');
  assert.equal((await hook('order.paid', 'pay_7', ck.body.razorpayOrderId, 'evt_7b')).status, 200);
  assert.deepEqual((await refunds()).map((r) => r.status), ['refunded']);
});

test('the payment timeout leaves an order alone when it was paid in the meantime', async () => {
  const u = await c.customer('9811100008');
  const v = (await c.api.get('/v1/products/onion')).body.variants[0].id;
  const o = await c.order(u.token, [{ variantId: v, quantity: 1 }], { paymentMethod: 'upi' });
  const ck = await c.api.post(`/v1/payments/razorpay/orders/${o.body.id}`).set(bearer(u.token));
  await hook('payment.captured', 'pay_8', ck.body.razorpayOrderId, 'evt_8');
  await c.app.get(OrdersService).cancel(o.body.id, { id: null, view: 'system' }, { note: 'Online payment not completed' });
  assert.equal((await c.owner.query(`SELECT status FROM orders WHERE id=$1`, [o.body.id])).rows[0].status, 'placed');
});

const onion = async () => (await c.api.get('/v1/products/onion')).body.variants[0].id as string;
/** Pays whatever the order is waiting for; returns the Razorpay order it was paid on. */
const pay = async (token: string, orderId: string, payment: string) => {
  const ck = await c.api.post(`/v1/payments/razorpay/orders/${orderId}`).set(bearer(token));
  assert.equal(ck.status, 200, JSON.stringify(ck.body));
  await hook('payment.captured', payment, ck.body.razorpayOrderId, `evt_${payment}`);
  return ck.body;
};
const add = (token: string, orderId: string, variantId: string, key: string) => c.api.post(`/v1/orders/${orderId}/additions`).set(bearer(token))
  .set('idempotency-key', key).send({ items: [{ variantId, quantity: 2 }], paymentMethod: 'upi' });

test('cancelling refunds the payment less the deductions the admin entered', async () => {
  const u = await c.customer('9811100010'); const admin = bearer(await c.admin()); const v = await onion();
  const o = await c.order(u.token, [{ variantId: v, quantity: 2 }]);
  await pay(u.token, o.body.id, 'pay_10');
  const total = o.body.bill.totalPaise;
  const cancel = (deductions: unknown) => c.api.post(`/v1/admin/orders/${o.body.id}/cancel`).set(admin).send({ deductions });
  assert.equal((await cancel([{ name: 'Travelling charge', amountPaise: total + 1 }])).body.error.code, 'deduction_too_high');
  assert.equal((await c.api.get(`/v1/orders/${o.body.id}`).set(bearer(u.token))).body.status, 'placed');
  const done = await cancel([{ name: 'Travelling charge', amountPaise: 2000 }, { name: 'Managing charge', amountPaise: 600 }]);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(refunded.filter((r) => r.payment === 'pay_10').map((r) => r.amount), [total - 2600]);
  const seen = (await c.api.get(`/v1/orders/${o.body.id}`).set(bearer(u.token))).body;
  assert.deepEqual(seen.refund, { paidPaise: total, deductions: [{ name: 'Travelling charge', amountPaise: 2000 }, { name: 'Managing charge', amountPaise: 600 }], amountPaise: total - 2600, status: 'sent' });
  assert.equal(seen.payments[0].status, 'partially_refunded');
  assert.match((await c.api.get('/v1/me/notifications').set(bearer(u.token))).body.items[0].body, /Travelling charge ₹20, Managing charge ₹6/);
});

test('a refund Razorpay turns down waits on the Refunds page and is sent once later', async () => {
  const u = await c.customer('9811100011'); const admin = bearer(await c.admin()); const v = await onion();
  const o = await c.order(u.token, [{ variantId: v, quantity: 1 }]);
  await pay(u.token, o.body.id, 'pay_11');
  refundsDown = true;
  assert.equal((await c.api.post(`/v1/admin/orders/${o.body.id}/cancel`).set(admin).send({})).body.refund.status, 'pending');
  const row = (await c.api.get('/v1/admin/refunds').set(admin)).body.find((r: any) => r.orderId === o.body.id);
  assert.deepEqual([row.status, row.canSend], ['pending', true]);
  assert.equal((await c.api.post(`/v1/admin/refunds/${row.id}/send`).set(admin)).body.error.code, 'refund_failed');
  refundsDown = false;
  const both = await Promise.all([1, 2].map(() => c.api.post(`/v1/admin/refunds/${row.id}/send`).set(admin)));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(refunded.filter((r) => r.payment === 'pay_11').length, 1);
});

test('items added later are paid online and join the order only once paid', async () => {
  const u = await c.customer('9811100012'); const v = await onion();
  const o = await c.order(u.token, [{ variantId: v, quantity: 1 }]);
  assert.equal((await add(u.token, o.body.id, v, 'add-early-1')).body.error.code, 'payment_pending');
  await pay(u.token, o.body.id, 'pay_12');
  const held = await stockOf(v);
  const r = await add(u.token, o.body.id, v, 'add-12345678');
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.items.length, 1, 'not part of the order yet');
  assert.equal(r.body.bill.totalPaise, o.body.bill.totalPaise);
  assert.ok((await stockOf(v)) > held);
  const admin = bearer(await c.admin());
  assert.equal((await c.api.post(`/v1/admin/orders/${o.body.id}/pack`).set(admin)).body.error.code, 'customer_adding');
  const ck = await pay(u.token, o.body.id, 'pay_13');
  assert.equal(ck.amountPaise, r.body.pendingAddition.amountPaise);
  const now = (await c.api.get(`/v1/orders/${o.body.id}`).set(bearer(u.token))).body;
  assert.equal(now.items.length, 2);
  assert.equal(now.pendingAddition, null);
  assert.equal(now.bill.totalPaise, o.body.bill.totalPaise + ck.amountPaise);
  // Cancelling refunds both payments, taking a deduction larger than the first from the next.
  await c.api.post(`/v1/admin/orders/${o.body.id}/cancel`).set(admin).send({ deductions: [{ name: 'Travelling charge', amountPaise: 1000 }] });
  const back = refunded.filter((x) => ['pay_12', 'pay_13'].includes(x.payment)).reduce((s, x) => s + x.amount, 0);
  assert.equal(back, now.bill.totalPaise - 1000);
});

test('added items that were not paid are dropped when packing starts, and late money goes back', async () => {
  const u = await c.customer('9811100013'); const v = await onion(); const admin = bearer(await c.admin());
  const o = await c.order(u.token, [{ variantId: v, quantity: 1 }]);
  await pay(u.token, o.body.id, 'pay_14');
  const held = await stockOf(v);
  await add(u.token, o.body.id, v, 'add-late-123');
  const ck = await c.api.post(`/v1/payments/razorpay/orders/${o.body.id}`).set(bearer(u.token));
  await c.owner.query(`UPDATE order_additions SET requested_at = now() - interval '6 minutes' WHERE order_id=$1`, [o.body.id]);
  assert.equal((await c.api.post(`/v1/admin/orders/${o.body.id}/pack`).set(admin)).body.status, 'packed');
  assert.equal(await stockOf(v), held);
  await hook('payment.captured', 'pay_15', ck.body.razorpayOrderId, 'evt_15');
  const now = (await c.api.get(`/v1/orders/${o.body.id}`).set(bearer(u.token))).body;
  assert.equal(now.items.length, 1);
  const owed = (await c.api.get('/v1/admin/refunds').set(admin)).body.filter((r: any) => r.orderId === o.body.id);
  assert.deepEqual(owed.map((r: any) => [r.amountPaise, r.status]), [[ck.body.amountPaise, 'pending']]);
});
