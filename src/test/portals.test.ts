// The packer and rider portals, the 10-minute timer, delivery areas, charges and the rules before an order is taken.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client } from 'pg';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { OrderAlertsService } from '../staff/alerts';
import { Ctx, bearer, setup } from './helpers';

let c: Ctx; let admin: { authorization: string }; let packer: { id: string; token: string };
let ravi: { id: string; token: string }; let sunil: { id: string; token: string }; let tomato: string;
before(async () => {
  c = await setup();
  admin = bearer(await c.admin());
  packer = await c.staff('packer', 'Pooja');
  ravi = await c.staff('rider', 'Ravi');
  sunil = await c.staff('rider', 'Sunil');
  tomato = await c.variant('tomato', '500 g');
});
after(async () => { await c.close(); });
const p = (path: string, body?: object) => c.api.post(`/v1/packer/${path}`).set(bearer(packer.token)).send(body ?? {});
const placed = async (phone: string) => {
  const u = await c.customer(phone);
  const o = await c.order(u.token, [{ variantId: tomato, quantity: 2 }]);
  assert.equal(o.status, 201, JSON.stringify(o.body));
  return { u, id: o.body.id as string, number: o.body.number as string };
};
const MONEY = /paise|price|₹|coupon|payment|discount|"bill"|mrp/i;

test('each staff website accepts only its own logins', async () => {
  const login = (email: string, password: string, portal?: string) => c.api.post('/v1/auth/staff/login').send({ email, password, portal });
  const wrong = await login('ravi@rockscart.test', 'rider-password-1', 'packer');
  assert.deepEqual([wrong.status, wrong.body.error.code, wrong.body.error.details.portal], [403, 'wrong_portal', 'rider']);
  assert.equal((await login('pooja@rockscart.test', 'packer-password-1', 'admin')).body.error.code, 'wrong_portal');
  assert.equal((await login('owner@rockscart.test', 'correct-horse-battery', 'rider')).body.error.code, 'wrong_portal');
  assert.equal((await login('ravi@rockscart.test', 'wrong-password-x', 'packer')).status, 401, 'a wrong password says nothing about the account');
  assert.equal((await login('ravi@rockscart.test', 'rider-password-1', 'rider')).status, 200);
  assert.equal((await login('ravi@rockscart.test', 'rider-password-1')).status, 200, 'the older site keeps working');
});

test('a packer sees paid orders without prices or phone number, and nothing else', async () => {
  const o = await placed('9400000001');
  const list = await c.api.get('/v1/packer/orders').set(bearer(packer.token));
  const one = list.body.find((x: any) => x.id === o.id);
  assert.match(one.items[0].name, /^Tomato/);
  assert.equal(one.address.recipientName, 'Asha Verma');
  assert.equal(one.address.phone, undefined);
  assert.doesNotMatch(JSON.stringify(list.body), MONEY);
  // An order whose money has not arrived does not exist for the packer.
  await c.owner.query(`UPDATE payments SET status='pending', provider='razorpay' WHERE order_id=$1`, [o.id]);
  assert.equal((await c.api.get(`/v1/packer/orders/${o.id}`).set(bearer(packer.token))).status, 404);
  await c.owner.query(`UPDATE payments SET status='paid', provider='demo' WHERE order_id=$1`, [o.id]);
  for (const path of ['admin/orders', 'admin/summary', 'admin/customers', 'admin/staff', 'admin/refunds', 'rider/orders', 'orders']) {
    assert.equal((await c.api.get(`/v1/${path}`).set(bearer(packer.token))).status, 403, path);
  }
  assert.equal((await c.api.post(`/v1/admin/orders/${o.id}/cancel`).set(bearer(packer.token)).send({})).status, 403);
  assert.equal((await c.api.get('/v1/packer/orders').set(bearer(ravi.token))).status, 403);
});

test('packer packs and picks a rider; the rider accepts and only then sends it out', async () => {
  const o = await placed('9400000002');
  const riders = await c.api.get('/v1/packer/riders').set(bearer(packer.token));
  assert.deepEqual(riders.body.map((r: any) => r.name), ['Ravi', 'Sunil']);
  assert.equal((await p(`orders/${o.id}/assign`, { riderId: ravi.id })).body.error.code, 'not_packed', 'packing comes first');
  assert.equal((await p(`orders/${o.id}/pack`)).body.status, 'packed');
  const chosen = await p(`orders/${o.id}/assign`, { riderId: ravi.id });
  assert.equal(chosen.body.rider.name, 'Ravi');
  assert.equal(new Date(chosen.body.rider.acceptBy).getTime() - new Date(chosen.body.rider.assignedAt).getTime(), 600_000);
  const r = (path: string, who = ravi) => c.api.post(`/v1/rider/orders/${o.id}/${path}`).set(bearer(who.token));
  assert.equal((await r('accept', sunil)).status, 404, 'another rider cannot take it');
  assert.equal((await r('start')).body.error.code, 'accept_first');
  const accepted = await r('accept');
  assert.ok(accepted.body.acceptedAt);
  assert.doesNotMatch(JSON.stringify(accepted.body), MONEY);
  assert.equal((await p(`orders/${o.id}/no-rider`)).body.error.code, 'already_accepted');
  assert.equal((await r('start')).body.status, 'out_for_delivery');
  assert.equal((await p(`orders/${o.id}/assign`, { riderId: sunil.id })).body.error.code, 'already_out');
  assert.equal((await p(`orders/${o.id}/remove-rider`)).body.error.code, 'already_out');
});

test('the admin sees how many orders each packer packed and each rider delivered', async () => {
  const get = async (id: string) => (await c.api.get(`/v1/admin/staff/${id}`).set(admin)).body;
  const [p0, r0] = [await get(packer.id), await get(ravi.id)];
  const o = await placed('9400000011');
  await p(`orders/${o.id}/pack`);
  await p(`orders/${o.id}/assign`, { riderId: ravi.id });
  const r = (path: string) => c.api.post(`/v1/rider/orders/${o.id}/${path}`).set(bearer(ravi.token));
  await r('accept'); await r('start');
  assert.equal((await get(ravi.id)).delivered.total, r0.delivered.total, 'counted only once delivered');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  assert.equal((await r('deliver').attach('photo', png, 'x.png')).status, 200);
  const [p1, r1] = [await get(packer.id), await get(ravi.id)];
  assert.deepEqual([p1.packed.total - p0.packed.total, p1.packed.today - p0.packed.today, p1.packed.reachedCustomer - p0.packed.reachedCustomer], [1, 1, 1]);
  assert.deepEqual([r1.delivered.total - r0.delivered.total, r1.delivered.month - r0.delivered.month, r1.packed.total], [1, 1, 0]);
  assert.deepEqual([p1.orders[0].number, r1.orders[0].number, r1.orders[0].status], [o.number, o.number, 'delivered']);
  const inList = (await c.api.get('/v1/admin/staff').set(admin)).body.find((s: any) => s.id === ravi.id);
  assert.deepEqual(inList.delivered, r1.delivered);
  assert.equal((await c.api.get(`/v1/admin/staff/${o.u.id}`).set(admin)).status, 404, 'a customer is not staff');
  assert.equal((await c.api.get(`/v1/admin/staff/${ravi.id}`).set(bearer(packer.token))).status, 403);
});

test('the packer can take an order back from a rider who accepted, and choose anyone again', async () => {
  const o = await placed('9400000010');
  await p(`orders/${o.id}/pack`);
  await p(`orders/${o.id}/assign`, { riderId: ravi.id });
  const accept = () => c.api.post(`/v1/rider/orders/${o.id}/accept`).set(bearer(ravi.token));
  assert.ok((await accept()).body.acceptedAt);
  const removed = await p(`orders/${o.id}/remove-rider`);
  assert.deepEqual([removed.status, removed.body.status, removed.body.rider], [200, 'packed', null]);
  assert.equal((await c.api.get(`/v1/rider/orders/${o.id}`).set(bearer(ravi.token))).status, 404, 'gone from the rider at once');
  assert.equal((await c.api.post(`/v1/rider/orders/${o.id}/start`).set(bearer(ravi.token))).status, 404);
  const note = (await c.api.get('/v1/me/notifications').set(bearer(ravi.token))).body.items[0];
  assert.equal(note.title, `Order #${o.number} is no longer yours`);
  assert.equal((await p(`orders/${o.id}/remove-rider`)).status, 200, 'pressing twice does no harm');
  const again = await p(`orders/${o.id}/assign`, { riderId: ravi.id });
  assert.deepEqual([again.body.rider.name, again.body.rider.acceptedAt], ['Ravi', null], 'the same rider starts afresh');
  assert.equal((await c.api.post(`/v1/packer/orders/${o.id}/remove-rider`).set(bearer(ravi.token))).status, 403);
});

test('no rider in 10 minutes: the admin is alerted once, and again only for the next rider', async () => {
  const alerts = c.app.get(OrderAlertsService);
  const mine = async (id: string) => (await c.api.get('/v1/admin/order-alerts').set(admin)).body.filter((a: any) => a.orderId === id);
  /** Moves the clock on by ten minutes for this order. */
  const late = (id: string) => c.owner.query(`UPDATE order_alerts SET created_at = created_at - interval '10 minutes' WHERE order_id=$1`, [id])
    .then(() => c.owner.query(`UPDATE rider_assignments SET assigned_at = now() - interval '10 minutes' WHERE order_id=$1 AND ended_at IS NULL`, [id]));
  const o = await placed('9400000003');
  await p(`orders/${o.id}/pack`);
  assert.equal((await p(`orders/${o.id}/no-rider`)).body.error.code, 'rider_required');
  await p(`orders/${o.id}/assign`, { riderId: ravi.id });
  assert.equal(await alerts.raiseOverdue(), 0);
  assert.equal((await p(`orders/${o.id}/no-rider`)).body.error.code, 'too_early');
  await late(o.id);
  assert.equal(await alerts.raiseOverdue(), 1);
  assert.equal(await alerts.raiseOverdue(), 0);
  const [a] = await mine(o.id);
  assert.deepEqual([a.kind, a.orderNumber, a.raisedBy], ['no_rider', o.number, 'Timer']);
  assert.equal((await p(`orders/${o.id}/no-rider`)).status, 200);
  assert.equal((await mine(o.id)).length, 1);
  await p(`orders/${o.id}/assign`, { riderId: sunil.id });
  assert.equal((await mine(o.id)).length, 0, 'a new rider starts a new timer');
  await late(o.id);
  assert.equal(await alerts.raiseOverdue(), 1);
  await c.api.post(`/v1/rider/orders/${o.id}/accept`).set(bearer(sunil.token));
  assert.equal((await mine(o.id)).length, 0, 'accepting closes the alert');
});

test('item not available: alert with order number; WhatsApp by link, or by itself once a provider and number exist', async () => {
  const o = await placed('9400000004');
  const item = (await c.api.get(`/v1/packer/orders/${o.id}`).set(bearer(packer.token))).body.items[0].id;
  const press = () => p(`orders/${o.id}/items/${item}/unavailable`);
  c.hooks.length = 0;
  const none = await press();
  assert.deepEqual([none.body.sentOnWhatsapp, none.body.whatsappUrl], [false, null], 'no number saved yet');
  assert.match(none.body.message, new RegExp(`^Order #${o.number}: Tomato .*\\(500 g × 2\\) is not available`));
  await press();
  assert.equal((await c.api.get('/v1/admin/order-alerts').set(admin)).body.filter((a: any) => a.orderId === o.id).length, 1);
  const inbox = (await c.api.get('/v1/me/notifications').set(admin)).body.items.filter((n: any) => n.orderId === o.id);
  assert.equal(inbox.length, 1);

  assert.equal((await c.api.put('/v1/admin/settings/admin_alerts').set(admin).send({ value: { whatsapp: '9876500000' } })).status, 200);
  const second = await placed('9400000005');
  const its = (await c.api.get(`/v1/packer/orders/${second.id}`).set(bearer(packer.token))).body.items[0].id;
  assert.equal((await p(`orders/${second.id}/items/${its}/unavailable`)).body.sentOnWhatsapp, true);
  while ((await c.worker.processBatch()) > 0);
  const sent = c.hooks.filter((h) => h.path === '/whatsapp');
  assert.deepEqual(sent.map((h) => [h.body.to, h.body.data.orderNumber]), [['+919876500000', second.number]]);

  const [alert] = (await c.api.get('/v1/admin/order-alerts').set(admin)).body;
  assert.equal((await c.api.post(`/v1/admin/order-alerts/${alert.id}/resolve`).set(admin)).status, 204);
  assert.ok(!(await c.api.get('/v1/admin/order-alerts').set(admin)).body.some((a: any) => a.id === alert.id));
  await c.api.put('/v1/admin/settings/admin_alerts').set(admin).send({ value: { whatsapp: null } });
});

test('both a phone number and an email are needed before ordering', async () => {
  const u = await c.customer('9400000006');
  await c.owner.query(`UPDATE accounts SET email=NULL WHERE id=$1`, [u.id]);
  assert.equal((await c.order(u.token, [{ variantId: tomato, quantity: 1 }])).body.error.code, 'email_required');
  await c.owner.query(`UPDATE accounts SET email='only@mail.test', phone_e164=NULL WHERE id=$1`, [u.id]);
  assert.equal((await c.order(u.token, [{ variantId: tomato, quantity: 1 }])).body.error.code, 'phone_required');
});

test('delivery follows the sector and society list, never the pincode', async () => {
  const u = await c.customer('9400000007');
  const base = { label: 'Home', recipientName: 'Asha', phone: '9812345678', house: '12' };
  const add = (extra: object) => c.api.post('/v1/me/addresses').set(bearer(u.token)).send({ ...base, ...extra });
  assert.equal((await add({ street: 'MG Road', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' })).body.error.code, 'area_required');
  const areas = (await c.api.get('/v1/delivery-areas')).body;
  assert.deepEqual(areas.map((s: any) => s.name), Array.from({ length: 15 }, (_, i) => `Sector ${75 + i}`));

  const sector = (await c.api.post('/v1/admin/delivery-areas/sectors').set(admin).send({ name: 'Sector 90' })).body.id;
  const society = (await c.api.post(`/v1/admin/delivery-areas/sectors/${sector}/societies`).set(admin).send({ name: 'Test Heights' })).body.id;
  assert.equal((await c.api.post(`/v1/admin/delivery-areas/sectors/${sector}/societies`).set(admin).send({ name: 'Test Heights' })).body.error.code, 'name_exists');
  const a = await add({ societyId: society });
  assert.deepEqual([a.status, a.body.street, a.body.canDeliver, a.body.pincode], [201, 'Test Heights, Sector 90', true, null]);
  assert.equal((await c.order(u.token, [{ variantId: tomato, quantity: 1 }])).status, 201);

  await c.api.patch(`/v1/admin/delivery-areas/societies/${society}`).set(admin).send({ name: 'Test Towers' });
  assert.equal((await c.api.get('/v1/me/addresses').set(bearer(u.token))).body[0].street, 'Test Towers, Sector 90');
  await c.api.patch(`/v1/admin/delivery-areas/sectors/${sector}`).set(admin).send({ active: false });
  assert.ok(!(await c.api.get('/v1/delivery-areas')).body.some((s: any) => s.id === sector));
  assert.equal((await c.order(u.token, [{ variantId: tomato, quantity: 1 }])).body.error.code, 'area_unavailable');
  assert.equal((await add({ societyId: society })).body.error.code, 'area_unavailable');
  // An address saved before this rule has no society: the customer picks one before the next order.
  await c.owner.query(`UPDATE addresses SET society_id=NULL WHERE id=$1`, [a.body.id]);
  assert.equal((await c.order(u.token, [{ variantId: tomato, quantity: 1 }])).body.error.code, 'area_required');
  assert.equal((await c.api.patch('/v1/me/preferences').set(bearer(u.token)).send({ societyId: await c.society() })).body.societyId, await c.society());
});

test('the admin sees who lives outside our delivery areas, and how to reach them', async () => {
  const u = await c.customer('9400000017'); const other = await c.customer('9400000018');
  const ask = (token: string, body: object) => c.api.put('/v1/me/area-request').set(bearer(token)).send(body);
  const list = async (done = false) => (await c.api.get(`/v1/admin/delivery-areas/requests?done=${done}`).set(admin)).body;
  const mine = async () => (await c.api.get('/v1/me/preferences').set(bearer(u.token))).body.areaRequest;
  await c.api.patch('/v1/me').set(bearer(u.token)).send({ name: 'Meera', email: 'meera@example.com' });
  assert.equal(await mine(), null);
  assert.equal((await ask(u.token, { sector: ' ', society: 'House 12', city: 'Faridabad' })).status, 400);
  const place = { sector: 'Sector 19', society: 'House 12', city: 'Faridabad' };
  assert.deepEqual((await ask(u.token, place)).body, place);
  assert.equal((await ask(other.token, { ...place, sector: 'sector 19' })).status, 200);
  assert.deepEqual(await mine(), place);

  const now = await list();
  assert.deepEqual(now.places.map((p: any) => [p.sector.toLowerCase(), p.city, p.customers]), [['sector 19', 'Faridabad', 2]]);
  const r = now.items.find((x: any) => x.customerId === u.id);
  assert.deepEqual([r.name, r.phone, r.email, r.sector, r.society], ['Meera', '+919400000017', 'meera@example.com', 'Sector 19', 'House 12']);
  const inbox = (await c.api.get('/v1/me/notifications?limit=50').set(admin)).body.items.filter((n: any) => n.event === 'area_request');
  assert.equal(inbox.length, 2);
  assert.ok(!JSON.stringify(inbox).includes('Meera'));
  assert.equal((await c.api.get('/v1/admin/delivery-areas/requests').set(bearer(u.token))).status, 403);

  assert.equal((await c.api.patch(`/v1/admin/delivery-areas/requests/${r.id}`).set(admin).send({ done: true })).status, 200);
  assert.deepEqual([(await list()).items.length, (await list(true)).items[0].id], [1, r.id]);
  // Asking for another place puts the same customer back on the list once.
  await ask(u.token, { ...place, sector: 'Sector 21' });
  assert.deepEqual((await list()).items.map((x: any) => x.sector), ['Sector 21', 'sector 19']);
  // Finding their society, or deleting the account, takes them off it.
  await c.api.patch('/v1/me/preferences').set(bearer(other.token)).send({ societyId: await c.society() });
  assert.deepEqual((await list()).items.map((x: any) => x.customerId), [u.id]);
  assert.equal((await c.api.delete('/v1/me').set(bearer(u.token))).status, 204);
  assert.deepEqual([(await list()).items.length, (await list(true)).items.length], [0, 1]);
});

test('handling fee and other charges appear on new bills and are not charged on added items', async () => {
  const terms = { deliveryFeePaise: 2500, freeDeliveryMinPaise: 19900, addItemsWindowMinutes: 30 };
  await c.api.post('/v1/admin/pricing').set(admin).send({ ...terms, handlingFeePaise: 500, extraCharges: [{ name: 'Packing', amountPaise: 300 }] });
  assert.deepEqual((({ handlingFeePaise, extraCharges }) => [handlingFeePaise, extraCharges])((await c.api.get('/v1/config')).body), [500, [{ name: 'Packing', amountPaise: 300 }]]);
  const { u, id } = await placed('9400000008');
  const o = (await c.api.get(`/v1/orders/${id}`).set(bearer(u.token))).body;
  assert.deepEqual(o.bill.charges, [{ name: 'Handling fee', amountPaise: 500 }, { name: 'Packing', amountPaise: 300 }]);
  assert.equal(o.bill.totalPaise, 4000 + 2500 + 800);
  const added = await c.api.post(`/v1/orders/${id}/additions`).set(bearer(u.token)).set('idempotency-key', 'charges-add-1').send({ items: [{ variantId: tomato, quantity: 1 }], paymentMethod: 'upi' });
  assert.equal(added.body.bill.totalPaise, o.bill.totalPaise + 2000);
  await c.api.post('/v1/admin/pricing').set(admin).send(terms);
  assert.equal((await c.api.put('/v1/admin/settings/delivery_terms').set(admin).send({ value: 'We deliver 7 am to 9 pm.' })).status, 200);
  assert.equal((await c.api.get('/v1/config')).body.deliveryTerms, 'We deliver 7 am to 9 pm.');
});

test('customers live now counts each customer once, for two minutes', async () => {
  const live = async () => (await c.api.get('/v1/admin/summary').set(admin)).body.customersLive;
  const u = await c.customer('9400000009');
  const start = await live();
  for (let i = 0; i < 2; i++) assert.equal((await c.api.post('/v1/me/live').set(bearer(u.token))).status, 204);
  assert.equal(await live(), start + 1);
  await c.owner.query(`UPDATE accounts SET last_seen_at = now() - interval '121 seconds' WHERE id=$1`, [u.id]);
  assert.equal(await live(), start);
});

test('the update keeps riders and old orders: RC10001 becomes 101 and the next order follows', async () => {
  const url = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
  const name = `rc_old_${Date.now()}`;
  const root = new Client({ connectionString: url }); await root.connect();
  await root.query(`CREATE DATABASE ${name}`);
  const db = new Client({ connectionString: url.replace(/\/[^/]+$/, `/${name}`), options: '-c search_path=rockscart,public' }); await db.connect();
  try {
    const dir = join(__dirname, '..', '..', 'sql');
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files.filter((x) => x < '006')) await db.query(await readFile(join(dir, f), 'utf8'));
    await db.query(`INSERT INTO accounts(email, display_name, password_hash) VALUES ('r1@x.test','Rider One','hash-1')`);
    await db.query(`INSERT INTO account_roles(account_id, role_code) SELECT id, 'rider' FROM accounts`);
    const order = () => db.query(
      `INSERT INTO orders(customer_id, address_snapshot, pricing_policy_id, add_items_until, subtotal_paise, delivery_fee_paise, total_paise, idempotency_key)
       SELECT a.id, '{}', p.id, now() + interval '30 minutes', 100, 0, 100, gen_random_uuid()::text FROM accounts a, pricing_policies p RETURNING id, order_number::int AS n`).then((r) => r.rows[0]);
    const old = [await order(), await order(), await order()];
    assert.deepEqual(old.map((o) => o.n), [10001, 10002, 10003]);
    await db.query(`INSERT INTO notifications(recipient_id, order_id, event_type, title, body, dedupe_key) SELECT id, $1, 'x', 'Order #RC10002 placed', '', 'x' FROM accounts`, [old[1].id]);
    await db.query(`INSERT INTO rider_assignments(order_id, rider_id, assigned_by) SELECT $1, id, id FROM accounts`, [old[0].id]);
    await db.query(await readFile(join(dir, files.find((x) => x.startsWith('006'))!), 'utf8'));
    assert.deepEqual((await db.query(`SELECT order_number::int AS n FROM orders ORDER BY 1`)).rows.map((r) => r.n), [101, 102, 103]);
    assert.equal((await order()).n, 104);
    assert.equal((await db.query(`SELECT title FROM notifications`)).rows[0].title, 'Order #102 placed');
    assert.deepEqual((await db.query(`SELECT email, password_hash, active, role_code FROM accounts JOIN account_roles ON account_id=id`)).rows,
      [{ email: 'r1@x.test', password_hash: 'hash-1', active: true, role_code: 'rider' }]);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM rider_assignments WHERE accepted_at IS NOT NULL`)).rows[0].n, 1, 'running deliveries do not set off the timer');
  } finally {
    await db.end();
    await root.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await root.end();
  }
});
