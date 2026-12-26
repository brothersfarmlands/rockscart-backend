import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Ctx, PNG, bearer, setup } from './helpers';

let c: Ctx;
let admin: string;
let rider1: { id: string; token: string }; let rider2: { id: string; token: string };
let piece: string; let productId: string;

async function makeRider(name: string, email: string) {
  const r = await c.api.post('/v1/admin/riders').set(bearer(admin)).send({ name, email, password: 'rider-password-1' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const login = await c.api.post('/v1/auth/staff/login').send({ email, password: 'rider-password-1' });
  assert.deepEqual(login.body.profile.roles, ['rider']);
  return { id: r.body.id as string, token: login.body.accessToken as string };
}
before(async () => {
  c = await setup();
  admin = await c.admin();
  rider1 = await makeRider('Ravi', 'ravi@rockscart.test');
  rider2 = await makeRider('Sunil', 'sunil@rockscart.test');
  const p = await c.api.post('/v1/admin/products').set(bearer(admin)).send({
    slug: 'staff-item', name: 'Staff Item', categorySlug: 'fruits', subcategorySlug: 'daily', stockUnit: 'piece', lowStockLimit: 20, openingStock: 100,
    variants: [{ label: '1 pc', stockUsage: 1, pricePaise: 1000, mrpPaise: 1200 }] });
  productId = p.body.id;
  piece = await c.variant('staff-item', '1 pc');
});
after(async () => { await c.close(); });

const level = async () => (await c.api.get('/v1/admin/inventory?limit=200').set(bearer(admin))).body.find((x: any) => x.productId === productId);
const placed = async (phone: string, qty = 2, whatsapp?: boolean) => {
  const u = await c.customer(phone, whatsapp);
  const o = await c.order(u.token, [{ variantId: piece, quantity: qty }]);
  assert.equal(o.status, 201, JSON.stringify(o.body));
  return { u, id: o.body.id as string, number: o.body.number as string };
};
const assign = (orderId: string, riderId: string, token = admin) => c.api.post(`/v1/admin/orders/${orderId}/assign`).set(bearer(token)).send({ riderId });
/** Packed, accepted by the rider and on its way. */
const sendOut = async (orderId: string, token: string) => {
  assert.equal((await c.api.post(`/v1/admin/orders/${orderId}/pack`).set(bearer(admin))).status, 200);
  assert.equal((await c.api.post(`/v1/rider/orders/${orderId}/accept`).set(bearer(token))).status, 200);
  return c.api.post(`/v1/rider/orders/${orderId}/start`).set(bearer(token));
};
const deliver = (orderId: string, token: string, file: Buffer | null = PNG) => {
  const req = c.api.post(`/v1/rider/orders/${orderId}/deliver`).set(bearer(token)).field('note', 'Handed to customer');
  return file ? req.attach('photo', file, { filename: 'photo.png', contentType: 'image/png' }) : req;
};

test('the admin lists show each product with its first picture', async () => {
  for (const path of ['inventory', 'products']) {
    const rows = (await c.api.get(`/v1/admin/${path}?limit=200`).set(bearer(admin))).body;
    assert.ok(rows.some((p: any) => /^https?:.*\.(webp|png|jpe?g)$/.test(p.image)), path);
  }
});

test('riders and customers cannot assign riders, and only to real active riders', async () => {
  const o = await placed('9200000001');
  assert.equal((await assign(o.id, rider1.id, rider1.token)).status, 403);
  assert.equal((await assign(o.id, rider1.id, o.u.token)).status, 403);
  assert.equal((await assign(o.id, o.u.id)).body.error.code, 'rider_invalid', 'a customer cannot be made the rider');
  const ok = await assign(o.id, rider1.id);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.rider.name, 'Ravi');
  assert.equal(ok.body.customer.phone, '+919200000001');
  const note = await c.api.get('/v1/me/notifications').set(bearer(rider1.token));
  assert.equal(note.body.items[0].event, 'order_assigned');
});

test('a rider sees only the orders assigned to them, with delivery details only', async () => {
  const mine = await placed('9200000002', 3);
  const theirs = await placed('9200000003');
  const nobody = await placed('9200000004');
  await assign(mine.id, rider1.id);
  await assign(theirs.id, rider2.id);
  const list = await c.api.get('/v1/rider/orders').set(bearer(rider1.token));
  const ids = list.body.map((o: any) => o.id);
  assert.ok(ids.includes(mine.id) && !ids.includes(theirs.id) && !ids.includes(nobody.id));
  const one = list.body.find((o: any) => o.id === mine.id);
  assert.equal(one.address.street, 'RPS Savana, Sector 88');
  assert.equal(one.address.phone, '+919812345678');
  assert.doesNotMatch(JSON.stringify(list.body), /paise|price|coupon|payment/i, 'no money anywhere');
  assert.equal(one.items[0].quantity, 3);
  for (const hidden of ['bill', 'payments', 'customer', 'timeline']) assert.equal(one[hidden], undefined, hidden);
  for (const id of [theirs.id, nobody.id]) {
    assert.equal((await c.api.get(`/v1/rider/orders/${id}`).set(bearer(rider1.token))).status, 404);
    assert.equal((await c.api.post(`/v1/rider/orders/${id}/start`).set(bearer(rider1.token))).status, 404);
    assert.equal((await deliver(id, rider1.token)).status, 404);
  }
  // reassigning takes the order away from the first rider straight away
  await assign(mine.id, rider2.id);
  assert.equal((await c.api.get(`/v1/rider/orders/${mine.id}`).set(bearer(rider1.token))).status, 404);
  assert.equal((await c.api.get(`/v1/rider/orders/${mine.id}`).set(bearer(rider2.token))).status, 200);
});

test('a rider cannot change stock, prices, staff or roles', async () => {
  const t = bearer(rider1.token);
  const tries = [
    c.api.post(`/v1/admin/inventory/${productId}/adjust`).set(t).set('idempotency-key', 'rider-try-1').send({ delta: 50, reason: 'x' }),
    c.api.patch(`/v1/admin/products/${productId}`).set(t).send({ lowStockLimit: 0 }),
    c.api.patch(`/v1/admin/variants/${piece}`).set(t).send({ pricePaise: 1 }),
    c.api.post('/v1/admin/riders').set(t).send({ name: 'X', email: 'x@rockscart.test', password: 'long-password-1' }),
    c.api.patch(`/v1/admin/accounts/${rider1.id}`).set(t).send({ active: true }),
    c.api.post('/v1/admin/pricing').set(t).send({ deliveryFeePaise: 0, freeDeliveryMinPaise: 0, addItemsWindowMinutes: 30 }),
    c.api.get('/v1/admin/orders').set(t), c.api.get('/v1/admin/customers').set(t), c.api.get('/v1/admin/stock-alerts').set(t),
    c.api.get('/v1/orders').set(t), c.api.get('/v1/me/addresses').set(t),
  ];
  for (const r of await Promise.all(tries)) assert.equal(r.status, 403);
  const roles = (await c.owner.query(`SELECT role_code FROM account_roles WHERE account_id=$1`, [rider1.id])).rows.map((r) => r.role_code);
  assert.deepEqual(roles, ['rider']);
  const body = await c.api.post('/v1/admin/riders').set(bearer(admin)).send({ name: 'Y', email: 'y@rockscart.test', password: 'long-password-1', role: 'super_admin' });
  assert.equal(body.status, 400, 'the rider endpoint accepts no role field at all');
});

test('full delivery: pack, send out, photo required, stock sold, cash collected, customer told on app and WhatsApp', async () => {
  const o = await placed('9200000005', 4, true);
  const start = await level();
  assert.equal((await c.api.post(`/v1/admin/orders/${o.id}/dispatch`).set(bearer(admin))).status, 404, 'only the rider sends an order out');
  await assign(o.id, rider1.id);
  assert.equal((await c.api.post(`/v1/admin/orders/${o.id}/pack`).set(bearer(admin))).body.status, 'packed');
  assert.equal((await deliver(o.id, rider1.token)).body.error.code, 'invalid_status', 'not yet out for delivery');
  assert.equal((await c.api.post(`/v1/rider/orders/${o.id}/start`).set(bearer(rider1.token))).body.error.code, 'accept_first');
  assert.ok((await c.api.post(`/v1/rider/orders/${o.id}/accept`).set(bearer(rider1.token))).body.acceptedAt);
  const out = await c.api.post(`/v1/rider/orders/${o.id}/start`).set(bearer(rider1.token));
  assert.equal(out.body.status, 'out_for_delivery');
  const customerView = await c.api.get(`/v1/orders/${o.id}`).set(bearer(o.u.token));
  assert.equal(customerView.body.rider.name, 'Ravi');
  assert.deepEqual(customerView.body.timeline.map((t: any) => t.status), ['placed', 'packed', 'out_for_delivery']);

  // no photo, or a file that is not really a picture, cannot complete the delivery
  assert.equal((await deliver(o.id, rider1.token, null)).body.error.code, 'photo_required');
  assert.equal((await deliver(o.id, rider1.token, Buffer.from('<html>not a picture</html>'))).body.error.code, 'photo_required');
  assert.equal((await c.api.get(`/v1/orders/${o.id}`).set(bearer(o.u.token))).body.status, 'out_for_delivery');
  assert.equal((await deliver(o.id, rider2.token)).status, 404, 'another rider cannot deliver it');

  const done = await deliver(o.id, rider1.token);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.status, 'delivered');
  assert.equal(done.body.hasDeliveryPhoto, true);
  assert.doesNotMatch(JSON.stringify(done.body), /paise/i);
  const end = await level();
  assert.deepEqual([end.onHand, end.reserved], [start.onHand - 4, start.reserved - 4]);
  assert.equal((await deliver(o.id, rider1.token)).body.error.code, 'invalid_status', 'cannot be delivered twice');
  assert.equal((await c.api.post(`/v1/admin/orders/${o.id}/cancel`).set(bearer(admin)).send({})).body.error.code, 'cannot_cancel');

  // customer inbox links each update to this order
  const inbox = (await c.api.get('/v1/me/notifications').set(bearer(o.u.token))).body;
  assert.deepEqual(inbox.items.map((n: any) => n.event), ['delivered', 'out_for_delivery', 'order_placed']);
  assert.ok(inbox.items.every((n: any) => n.orderId === o.id));
  assert.equal(inbox.items[1].title, `Order #${o.number} is out for delivery`);
  assert.equal(inbox.unread, 3);
  await c.api.post('/v1/me/notifications/read').set(bearer(o.u.token)).send({});
  assert.equal((await c.api.get('/v1/me/notifications').set(bearer(o.u.token))).body.unread, 0);

  // WhatsApp goes out through the provider webhook, once per update
  c.hooks.length = 0;
  while ((await c.worker.processBatch()) > 0);
  const wa = c.hooks.filter((h) => h.path === '/whatsapp' && h.body.to === '+919200000005');
  assert.deepEqual(wa.map((h) => h.body.template).sort(), ['delivered', 'out_for_delivery']);
  assert.equal(wa[0]!.body.data.orderNumber, o.number);
  assert.equal(await c.worker.processBatch(), 0, 'nothing is sent twice');
  const after = (await c.api.get('/v1/me/notifications').set(bearer(o.u.token))).body.items;
  assert.equal(after[0].sentOnWhatsapp, true);
});

test('the delivery photo is private: Super Admin and the delivering rider only', async () => {
  const o = await placed('9200000006');
  await assign(o.id, rider1.id);
  await sendOut(o.id, rider1.token);
  assert.equal((await deliver(o.id, rider1.token)).status, 200);
  const forAdmin = await c.api.get(`/v1/admin/orders/${o.id}/delivery-photo`).set(bearer(admin)).buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = []; res.on('data', (d: Buffer) => chunks.push(d)); res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  assert.equal(forAdmin.status, 200);
  assert.equal(forAdmin.headers['content-type'], 'image/png');
  assert.match(String(forAdmin.headers['cache-control']), /no-store/);
  assert.ok(Buffer.compare(forAdmin.body, PNG) === 0, 'the admin sees exactly the photo the rider uploaded');
  assert.equal((await c.api.get(`/v1/rider/orders/${o.id}/delivery-photo`).set(bearer(rider1.token))).status, 200);
  assert.equal((await c.api.get(`/v1/rider/orders/${o.id}/delivery-photo`).set(bearer(rider2.token))).status, 404);
  assert.equal((await c.api.get(`/v1/admin/orders/${o.id}/delivery-photo`).set(bearer(o.u.token))).status, 403);
  assert.equal((await c.api.get(`/v1/admin/orders/${o.id}/delivery-photo`)).status, 401);
  // no link to it anywhere in what the customer or rider receives, and the public /media path cannot reach it
  const key = (await c.owner.query(`SELECT m.storage_key, m.visibility FROM delivery_proofs d JOIN media_assets m ON m.id=d.photo_id WHERE d.order_id=$1`, [o.id])).rows[0];
  assert.equal(key.visibility, 'private');
  const customerJson = JSON.stringify((await c.api.get(`/v1/orders/${o.id}`).set(bearer(o.u.token))).body);
  assert.ok(!customerJson.includes('delivery-proofs') && !customerJson.includes(key.storage_key));
  assert.equal((await c.api.get(`/media/${key.storage_key}`)).status, 404);
  assert.equal((await c.api.get(`/media/../private/${key.storage_key}`)).status, 404);
  assert.deepEqual(await readdir(join(c.storageDir, 'private', 'delivery-proofs', o.id)), [key.storage_key.split('/').pop()!]);
  assert.equal((await c.api.get('/media/seed/products/tomato.webp')).status, 200, 'product pictures stay public');
});

test('switching WhatsApp off stops messages that were already queued; app notifications still arrive', async () => {
  const o = await placed('9200000007', 2, true);
  await assign(o.id, rider1.id);
  await sendOut(o.id, rider1.token);
  await c.api.patch('/v1/me/preferences').set(bearer(o.u.token)).send({ whatsappOptIn: false });
  c.hooks.length = 0;
  while ((await c.worker.processBatch()) > 0);
  assert.equal(c.hooks.filter((h) => h.body.to === '+919200000007').length, 0);
  const row = (await c.owner.query(
    `SELECT o.state, o.last_error_code FROM notification_outbox o JOIN notifications n ON n.id=o.notification_id WHERE n.recipient_id=$1 AND o.channel='whatsapp'`, [o.u.id])).rows;
  assert.deepEqual(row, [{ state: 'suppressed', last_error_code: 'consent_withdrawn' }]);
  await deliver(o.id, rider1.token);
  const queued = (await c.owner.query(
    `SELECT count(*)::int AS n FROM notification_outbox o JOIN notifications n ON n.id=o.notification_id WHERE n.recipient_id=$1 AND o.channel='whatsapp'`, [o.u.id])).rows[0].n;
  assert.equal(queued, 1, 'no WhatsApp job at all once opted out');
  assert.equal((await c.api.get('/v1/me/notifications').set(bearer(o.u.token))).body.items[0].event, 'delivered');
});

test('a customer who never agreed gets no WhatsApp; phone push goes to registered phones', async () => {
  const o = await placed('9200000008', 2, false);
  await c.api.put('/v1/me/devices').set(bearer(o.u.token)).send({ token: 'fcm-token-'.padEnd(40, 'x'), platform: 'android' });
  await assign(o.id, rider1.id);
  await sendOut(o.id, rider1.token);
  c.hooks.length = 0;
  while ((await c.worker.processBatch()) > 0);
  assert.equal(c.hooks.filter((h) => h.path === '/whatsapp').length, 0);
  const push = c.hooks.filter((h) => h.path === '/push');
  assert.equal(push.length, 1);
  assert.equal(push[0]!.body.tokens[0].platform, 'android');
  assert.equal(push[0]!.body.data.orderId, o.id);
});

test('each product has its own low-stock limit; reaching it alerts the Super Admin once', async () => {
  const before = await level();
  assert.equal(before.lowStockLimit, 20);
  assert.equal(before.isLowStock, false);
  const buy = before.available - 21; // leaves 21: still above this product's limit of 20
  const u = await c.customer('9200000009');
  await c.address(u.token);
  const key = (n: number) => `restock-${n}-${randomBytes(4).toString('hex')}`;
  await c.api.post(`/v1/admin/inventory/${productId}/adjust`).set(bearer(admin)).set('idempotency-key', key(1)).send({ delta: -(buy - 10), reason: 'Count correction' });
  const o1 = await c.order(u.token, [{ variantId: piece, quantity: 10 }]);
  assert.equal(o1.status, 201);
  assert.equal((await level()).available, 21);
  assert.equal((await c.api.get('/v1/admin/stock-alerts').set(bearer(admin))).body.filter((a: any) => a.productId === productId).length, 0);
  const o2 = await c.order(u.token, [{ variantId: piece, quantity: 1 }]); // now exactly at the limit
  assert.equal(o2.status, 201);
  assert.deepEqual([(await level()).available, (await level()).isLowStock], [20, true]);
  await c.order(u.token, [{ variantId: piece, quantity: 1 }]);
  const alerts = (await c.api.get('/v1/admin/stock-alerts').set(bearer(admin))).body.filter((a: any) => a.productId === productId);
  assert.equal(alerts.length, 1, 'one open alert per product, however many more orders arrive');
  assert.deepEqual([alerts[0].availableAtTrigger, alerts[0].limitAtTrigger], [20, 20]);
  const inbox = (await c.api.get('/v1/me/notifications').set(bearer(admin))).body.items.filter((n: any) => n.event === 'low_stock');
  assert.equal(inbox.length, 1);
  assert.match(inbox[0].title, /Low stock: Staff Item/);
  assert.equal((await c.api.get('/v1/me/notifications').set(bearer(rider1.token))).body.items.filter((n: any) => n.event === 'low_stock').length, 0);
  assert.equal((await c.api.get('/v1/admin/summary').set(bearer(admin))).body.openLowStockAlerts >= 1, true);

  // restocking closes the alert; the same restock request sent twice counts once
  const k = key(2);
  const restock = () => c.api.post(`/v1/admin/inventory/${productId}/adjust`).set(bearer(admin)).set('idempotency-key', k).send({ delta: 100, reason: 'Morning delivery' });
  assert.equal((await restock()).body.available, 119);
  assert.equal((await restock()).body.available, 119);
  assert.equal((await c.api.get('/v1/admin/stock-alerts').set(bearer(admin))).body.filter((a: any) => a.productId === productId).length, 0);
  // raising this product's own limit above its stock opens a fresh alert
  await c.api.patch(`/v1/admin/products/${productId}`).set(bearer(admin)).send({ lowStockLimit: 150 });
  assert.equal((await c.api.get('/v1/admin/stock-alerts').set(bearer(admin))).body.filter((a: any) => a.productId === productId).length, 1);
  await c.api.patch(`/v1/admin/products/${productId}`).set(bearer(admin)).send({ lowStockLimit: 20 });
  // stock promised to open orders cannot be written off
  const tooMuch = await c.api.post(`/v1/admin/inventory/${productId}/adjust`).set(bearer(admin)).set('idempotency-key', key(3)).send({ delta: -1000, reason: 'x' });
  assert.equal(tooMuch.body.error.code, 'stock_reserved');
});

test('admin cancels an order on its way: stock returns and the rider loses it', async () => {
  const o = await placed('9200000010', 5);
  await assign(o.id, rider1.id);
  await sendOut(o.id, rider1.token);
  const before = await level();
  for (const [path, token] of [[`/v1/orders/${o.id}/cancel`, o.u.token], [`/v1/admin/orders/${o.id}/cancel`, rider1.token]] as const) {
    assert.equal((await c.api.post(path).set(bearer(token)).send({})).status, 403, 'only the Super Admin cancels');
  }
  const r = await c.api.post(`/v1/admin/orders/${o.id}/cancel`).set(bearer(admin)).send({ note: 'Customer unreachable' });
  assert.equal(r.body.status, 'cancelled');
  assert.equal((await level()).reserved, before.reserved - 5);
  assert.equal((await c.api.get(`/v1/rider/orders/${o.id}`).set(bearer(rider1.token))).status, 404);
  assert.equal((await deliver(o.id, rider1.token)).status, 404);
  const audit = (await c.owner.query(`SELECT action FROM audit_logs WHERE entity_id=$1 ORDER BY created_at`, [o.id])).rows.map((x) => x.action);
  assert.deepEqual(audit, ['order.assign_rider', 'order.cancel']);
});

test('price and delivery-term changes apply to new orders only; a blocked rider is signed out', async () => {
  const old = await placed('9200000011', 2);
  await c.api.patch(`/v1/admin/variants/${piece}`).set(bearer(admin)).send({ pricePaise: 1100 });
  assert.equal((await c.api.patch(`/v1/admin/variants/${piece}`).set(bearer(admin)).send({ pricePaise: 5000 })).status, 400, 'price above MRP is refused');
  const terms = await c.api.post('/v1/admin/pricing').set(bearer(admin)).send({ deliveryFeePaise: 3000, freeDeliveryMinPaise: 24900, addItemsWindowMinutes: 45 });
  assert.equal(terms.status, 201);
  assert.deepEqual([(await c.api.get('/v1/config')).body.deliveryFeePaise, (await c.api.get('/v1/config')).body.addItemsWindowMinutes], [3000, 45]);
  const fresh = await c.order(old.u.token, [{ variantId: piece, quantity: 2 }]);
  assert.deepEqual([fresh.body.bill.subtotalPaise, fresh.body.bill.deliveryFeePaise], [2200, 3000]);
  const again = await c.api.get(`/v1/orders/${old.id}`).set(bearer(old.u.token));
  assert.deepEqual([again.body.bill.subtotalPaise, again.body.bill.deliveryFeePaise], [2000, 2500]);
  assert.match((await c.api.post('/v1/chat').send({ message: 'delivery fee?' })).body.text, /₹30 /);

  assert.equal((await c.api.patch(`/v1/admin/accounts/${rider2.id}`).set(bearer(admin)).send({ active: false })).status, 200);
  assert.equal((await c.api.get('/v1/rider/orders').set(bearer(rider2.token))).status, 401);
  assert.equal((await c.api.post('/v1/auth/staff/login').send({ email: 'sunil@rockscart.test', password: 'rider-password-1' })).status, 401);
  const o = await placed('9200000012');
  assert.equal((await assign(o.id, rider2.id)).body.error.code, 'rider_invalid', 'a blocked rider cannot be given orders');
});

test('admin uploads: real pictures only, banner changes show up in the app', async () => {
  const bad = await c.api.post('/v1/admin/media').set(bearer(admin)).field('purpose', 'banner').attach('file', Buffer.from('<svg onload=alert(1)>'), { filename: 'x.png', contentType: 'image/png' });
  assert.equal(bad.body.error.code, 'file_invalid');
  const up = await c.api.post('/v1/admin/media').set(bearer(admin)).field('purpose', 'banner').attach('file', PNG, { filename: 'b.png', contentType: 'image/png' });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.match(up.body.url, /^http:\/\/media\.test\/media\/banner\/.+\.png$/);
  const made = await c.api.post('/v1/admin/banners').set(bearer(admin)).send({ title: 'Weekend sale', label: 'NEW', imageId: up.body.id, tone: 'sun', placement: 'deals', categorySlug: 'fruits', sortOrder: -1 });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await c.api.get('/v1/banners?placement=deals')).body[0].title, 'Weekend sale');
  assert.ok(!(await c.api.get('/v1/banners?placement=home')).body.some((b: any) => b.title === 'Weekend sale'));
  await c.api.patch(`/v1/admin/banners/${made.body.id}`).set(bearer(admin)).send({ active: false });
  assert.ok(!(await c.api.get('/v1/banners?placement=deals')).body.some((b: any) => b.title === 'Weekend sale'));
  assert.equal((await c.api.post('/v1/admin/media').set(bearer(rider1.token)).field('purpose', 'banner').attach('file', PNG, 'b.png')).status, 403);
});
