import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { parsePack, stockPlan } from '../cli/seed-catalogue';
import { computeBill, couponDiscount, deliveryFee } from '../orders/pricing';
import { Ctx, bearer, setup } from './helpers';

let c: Ctx;
let admin: string;
/** A product with round prices made through the admin API: ₹199 box and ₹1 piece, counted in pieces. */
let box: string; let piece: string; let testProductId: string;
before(async () => {
  c = await setup();
  admin = await c.admin();
  const p = await c.api.post('/v1/admin/products').set(bearer(admin)).send({
    slug: 'test-box', name: 'Test Box', categorySlug: 'fruits', subcategorySlug: 'daily', stockUnit: 'piece', lowStockLimit: 10, openingStock: 1000,
    variants: [{ label: '1 pc', stockUsage: 1, pricePaise: 100, mrpPaise: 150 }, { label: '1 box', stockUsage: 10, pricePaise: 19900, mrpPaise: 25000 }],
  });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  testProductId = p.body.id;
  piece = await c.variant('test-box', '1 pc');
  box = await c.variant('test-box', '1 box');
});
after(async () => { await c.close(); });
const stock = async (productId: string) => (await c.owner.query(`SELECT on_hand, reserved FROM inventory WHERE product_id=$1`, [productId])).rows[0];

// ---------- price rules (pure) ----------
const policy = { deliveryFeePaise: 2500, freeDeliveryMinPaise: 19900 };
test('delivery is ₹25 below ₹199 and free from ₹199', () => {
  assert.equal(deliveryFee(19800, policy), 2500);
  assert.equal(deliveryFee(19900, policy), 0);
  assert.equal(deliveryFee(0, policy), 0);
});
test('coupon amounts match the app: FRESH50, ROCKS10 with its ₹75 cap', () => {
  const fresh = { kind: 'flat' as const, value: 5000, minOrderPaise: 29900, maxDiscountPaise: null };
  const rocks = { kind: 'percent' as const, value: 10, minOrderPaise: 14900, maxDiscountPaise: 7500 };
  assert.equal(couponDiscount(fresh, 29800), 0);
  assert.equal(couponDiscount(fresh, 29900), 5000);
  assert.equal(couponDiscount(rocks, 14900), 1490);
  assert.equal(couponDiscount(rocks, 100000), 7500);
  assert.equal(computeBill([{ pricePaise: 3800, mrpPaise: 4800, quantity: 1 }], policy).totalPaise, 6300);
  assert.equal(computeBill([{ pricePaise: 3800, mrpPaise: 4800, quantity: 1 }], policy, undefined, { freeDelivery: true }).totalPaise, 3800);
});
test('pack sizes are counted in one stock unit per product', () => {
  assert.deepEqual(parsePack('500 g'), { unit: 'g', amount: 500 });
  assert.deepEqual(parsePack('1 kg (cut)'), { unit: 'g', amount: 1000 });
  assert.deepEqual(parsePack('1 L'), { unit: 'ml', amount: 1000 });
  assert.equal(parsePack('6 pcs').amount, 6);
  assert.deepEqual(stockPlan([{ label: '1 bunch (250 g)', price: 1, mrp: 1 }, { label: '500 g', price: 1, mrp: 1 }]), { unit: 'g', usage: [250, 500] });
  assert.deepEqual(stockPlan([{ label: '4 pcs (500–600 g)', price: 1, mrp: 1 }, { label: '1 kg', price: 1, mrp: 1 }]), { unit: 'g', usage: [550, 1000] });
  assert.deepEqual(stockPlan([{ label: '1 pc (1–1.5 kg)', price: 1, mrp: 1 }, { label: '2 pcs', price: 1, mrp: 1 }]), { unit: 'piece', usage: [1, 2] });
});

// ---------- catalogue ----------
test('the whole app catalogue is imported: 4 categories, 15 sub-categories, 133 products with pictures', async () => {
  const cats = await c.api.get('/v1/categories');
  assert.deepEqual(cats.body.map((x: any) => x.slug), ['vegetables', 'fruits', 'pulses', 'rice']);
  assert.equal(cats.body[2].name, 'Pulses & Oils');
  assert.equal(cats.body.flatMap((x: any) => x.subcategories).length, 15);
  assert.match(cats.body[0].image, /^http:\/\/media\.test\/media\/seed\/categories\//);
  const all = await c.api.get('/v1/products?limit=500');
  assert.equal(all.body.total, 134); // 133 imported + the test product
  const counts = (slug: string) => all.body.items.filter((p: any) => p.category === slug).length;
  assert.deepEqual([counts('vegetables'), counts('fruits'), counts('pulses'), counts('rice')], [75, 41, 15, 3]);
  assert.ok(all.body.items.filter((p: any) => p.slug !== 'test-box').every((p: any) => p.image && p.variants.length > 0 && p.inStock));
  const veg = await c.api.get('/v1/products?category=vegetables&sub=leafy');
  assert.ok(veg.body.total > 0 && veg.body.items.every((p: any) => p.subcategory === 'leafy'));
});

test('a product page returns prices in paise, other types and suggestions without repeats', async () => {
  const r = await c.api.get('/v1/products/tomato');
  assert.equal(r.status, 200);
  assert.equal(r.body.localName, 'Tamatar');
  assert.deepEqual(r.body.variants.map((v: any) => [v.label, v.pricePaise, v.mrpPaise]), [['250 g', 1100, 1300], ['500 g', 2000, 2500], ['1 kg', 3800, 4800]]);
  assert.equal(r.body.varieties.name, 'Tomato');
  assert.ok(r.body.varieties.products.length >= 1);
  const variety = new Set(r.body.varieties.products.map((p: any) => p.id));
  assert.ok(r.body.related.every((p: any) => !variety.has(p.id) && p.id !== r.body.id));
  assert.equal((await c.api.get(`/v1/products/${r.body.id}`)).body.slug, 'tomato');
  assert.equal((await c.api.get('/v1/products/does-not-exist')).status, 404);
});

test('search works in English and Hindi names and ranks exact matches first', async () => {
  const hindi = await c.api.get('/v1/products?q=tamatar');
  assert.ok(hindi.body.items.some((p: any) => p.slug === 'tomato'));
  const exact = await c.api.get('/v1/products?q=rajma');
  assert.equal(exact.body.items[0].slug, 'rajma');
  assert.equal((await c.api.get('/v1/products?q=zzzz')).body.total, 0);
  assert.equal((await c.api.get('/v1/products?q=')).body.total, 0);
});

test('config, banners and coupons match the app', async () => {
  const cfg = await c.api.get('/v1/config');
  assert.equal(cfg.body.deliveryFeePaise, 2500);
  assert.equal(cfg.body.freeDeliveryMinPaise, 19900);
  assert.equal(cfg.body.addItemsWindowMinutes, 30);
  assert.deepEqual(cfg.body.paymentMethods, ['upi', 'card']);
  assert.deepEqual(cfg.body.popularSearches, ['Tomato', 'Onion', 'Mango', 'Toor Dal', 'Banana', 'Rajma']);
  const banners = await c.api.get('/v1/banners?placement=home');
  assert.equal(banners.body.length, 5);
  assert.match(banners.body[0].video, /\.mp4$/);
  assert.equal(banners.body[1].video, null);
  assert.deepEqual((await c.api.get('/v1/coupons')).body.map((x: any) => x.code).sort(), ['FIRST100', 'FRESH50', 'ROCKS10']);
});

test('chat answers come from the live delivery terms, coupons, products and the customer\'s own order', async () => {
  const fee = await c.api.post('/v1/chat').send({ message: 'What are the delivery charges?' });
  assert.match(fee.body.text, /₹199/);
  assert.match(fee.body.text, /₹25/);
  assert.match((await c.api.post('/v1/chat').send({ message: 'any offers?' })).body.text, /FRESH50/);
  const found = await c.api.post('/v1/chat').send({ message: 'do you have tamatar' });
  assert.ok(found.body.products.some((p: any) => p.slug === 'tomato'));
  assert.match((await c.api.post('/v1/chat').send({ message: 'where is my order' })).body.text, /no orders yet/);
  const u = await c.customer('9100000001');
  const o = await c.order(u.token, [{ variantId: piece, quantity: 2 }]);
  const mine = await c.api.post('/v1/chat').set(bearer(u.token)).send({ message: 'where is my order' });
  assert.ok(mine.body.text.includes(o.body.number));
  assert.equal(mine.body.links[0].orderId, o.body.id);
});

// ---------- profile, addresses, wishlist ----------
test('addresses: first is default, only one default, each customer sees only their own', async () => {
  const a = await c.customer('9100000002');
  const b = await c.customer('9100000003');
  const first = await c.address(a.token);
  const list1 = await c.api.get('/v1/me/addresses').set(bearer(a.token));
  assert.equal(list1.body[0].isDefault, true);
  assert.equal(list1.body[0].phone, '+919812345678');
  const second = await c.api.post('/v1/me/addresses').set(bearer(a.token)).send({
    label: 'Work', recipientName: 'Asha', phone: '9812345678', house: '4th floor', societyId: await c.society('KLJ Greens'), isDefault: true });
  assert.equal(second.status, 201);
  const list2 = await c.api.get('/v1/me/addresses').set(bearer(a.token));
  assert.deepEqual(list2.body.map((x: any) => [x.label, x.isDefault]), [['Work', true], ['Home', false]]);
  assert.deepEqual((await c.api.get('/v1/me/addresses').set(bearer(b.token))).body, []);
  assert.equal((await c.api.delete(`/v1/me/addresses/${first}`).set(bearer(b.token))).status, 404);
  assert.equal((await c.api.put(`/v1/me/addresses/${first}`).set(bearer(b.token)).send({ ...list2.body[1], id: undefined })).status, 400);
  assert.equal((await c.api.delete(`/v1/me/addresses/${second.body.id}`).set(bearer(a.token))).status, 204);
  assert.equal((await c.api.get('/v1/me/addresses').set(bearer(a.token))).body[0].isDefault, true, 'the remaining address becomes the default');
  assert.equal((await c.api.post('/v1/me/addresses').set(bearer(a.token)).send({ label: 'Home', pincode: '12' })).status, 400);
});

test('profile, preferences and wishlist belong to the signed-in customer', async () => {
  const a = await c.customer('9100000004', false);
  assert.equal((await c.api.patch('/v1/me').set(bearer(a.token)).send({ name: 'Asha Verma', email: 'Asha@Example.com' })).body.email, 'asha@example.com');
  assert.equal((await c.api.get('/v1/me/preferences').set(bearer(a.token))).body.whatsappOptIn, false);
  const on = await c.api.patch('/v1/me/preferences').set(bearer(a.token)).send({ whatsappOptIn: true, theme: 'dark' });
  assert.deepEqual([on.body.whatsappOptIn, on.body.theme, on.body.orderUpdates], [true, 'dark', true]);
  const src = (await c.owner.query(`SELECT whatsapp_consent_source, whatsapp_consent_at FROM customer_preferences WHERE account_id=$1`, [a.id])).rows[0];
  assert.equal(src.whatsapp_consent_source, 'app_settings');
  assert.ok(src.whatsapp_consent_at);
  const tomato = (await c.api.get('/v1/products/tomato')).body.id;
  assert.equal((await c.api.put(`/v1/me/wishlist/${tomato}`).set(bearer(a.token))).status, 204);
  assert.equal((await c.api.put(`/v1/me/wishlist/${tomato}`).set(bearer(a.token))).status, 204);
  assert.deepEqual((await c.api.get('/v1/me/wishlist').set(bearer(a.token))).body.map((p: any) => p.slug), ['tomato']);
  assert.equal((await c.api.put(`/v1/me/wishlist/00000000-0000-4000-8000-000000000000`).set(bearer(a.token))).status, 404);
  assert.equal((await c.api.delete(`/v1/me/wishlist/${tomato}`).set(bearer(a.token))).status, 204);
  assert.deepEqual((await c.api.get('/v1/me/wishlist').set(bearer(a.token))).body, []);
});

// ---------- checkout ----------
test('an order below ₹199 pays ₹25 delivery; the server ignores any price the phone sends', async () => {
  const u = await c.customer('9100000005');
  const before = await stock(testProductId);
  const quote = await c.api.post('/v1/orders/quote').set(bearer(u.token)).send({ items: [{ variantId: piece, quantity: 198 }] });
  assert.equal(quote.status, 400, 'more than 50 of one item is refused');
  const q2 = await c.api.post('/v1/orders/quote').set(bearer(u.token)).send({ items: [{ variantId: piece, quantity: 50 }] });
  assert.deepEqual([q2.body.subtotalPaise, q2.body.deliveryFeePaise, q2.body.totalPaise], [5000, 2500, 7500]);
  const tampered = await c.order(u.token, [{ variantId: piece, quantity: 50, pricePaise: 1 } as any]);
  assert.equal(tampered.status, 400, 'unknown fields such as a price are rejected');
  const o = await c.order(u.token, [{ variantId: piece, quantity: 50 }]);
  assert.equal(o.status, 201, JSON.stringify(o.body));
  assert.match(o.body.number, /^1\d\d$/);
  assert.deepEqual(o.body.bill, { subtotalPaise: 5000, deliveryFeePaise: 2500, charges: [], discountPaise: 0, totalPaise: 7500, couponCode: null });
  assert.equal(o.body.status, 'placed');
  assert.equal(o.body.canAddItems, true);
  assert.equal(o.body.dueOnDeliveryPaise, 0, 'prepaid');
  assert.deepEqual([o.body.address.street, o.body.address.city, o.body.address.sector], ['RPS Savana, Sector 88', 'Faridabad', 'Sector 88']);
  assert.equal(o.body.items[0].name, 'Test Box');
  const after = await stock(testProductId);
  assert.deepEqual([after.on_hand, after.reserved - before.reserved], [before.on_hand, 50], 'stock is reserved, not yet removed');
  const inbox = await c.api.get('/v1/me/notifications').set(bearer(u.token));
  assert.equal(inbox.body.items[0].event, 'order_placed');
  assert.equal(inbox.body.items[0].orderId, o.body.id);
});

test('exactly ₹199 gets free delivery', async () => {
  const u = await c.customer('9100000006');
  const o = await c.order(u.token, [{ variantId: box, quantity: 1 }]);
  assert.deepEqual([o.body.bill.subtotalPaise, o.body.bill.deliveryFeePaise, o.body.bill.totalPaise], [19900, 0, 19900]);
  const under = await c.order(u.token, [{ variantId: piece, quantity: 49 }, { variantId: piece, quantity: 1 }]);
  assert.equal(under.body.items[0].quantity, 50, 'the same pack sent twice is merged');
});

test('coupons: ROCKS10, FRESH50 minimum, FIRST100 only on the first order', async () => {
  const u = await c.customer('9100000007');
  const low = await c.api.post('/v1/orders/quote').set(bearer(u.token)).send({ items: [{ variantId: box, quantity: 1 }], couponCode: 'FRESH50' });
  assert.equal(low.body.error.code, 'coupon_min_order');
  assert.equal((await c.api.post('/v1/orders/quote').set(bearer(u.token)).send({ items: [{ variantId: box, quantity: 1 }], couponCode: 'NOPE' })).body.error.code, 'coupon_invalid');
  const first = await c.order(u.token, [{ variantId: box, quantity: 3 }], { couponCode: 'first100' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.deepEqual([first.body.bill.subtotalPaise, first.body.bill.discountPaise, first.body.bill.totalPaise, first.body.bill.couponCode], [59700, 10000, 49700, 'FIRST100']);
  const again = await c.order(u.token, [{ variantId: box, quantity: 3 }], { couponCode: 'FIRST100' });
  assert.equal(again.body.error.code, 'coupon_first_order_only');
  const rocks = await c.order(u.token, [{ variantId: box, quantity: 5 }], { couponCode: 'ROCKS10' });
  assert.deepEqual([rocks.body.bill.subtotalPaise, rocks.body.bill.discountPaise], [99500, 7500]);
  const fresh = await c.order(u.token, [{ variantId: box, quantity: 2 }], { couponCode: 'FRESH50' });
  assert.deepEqual([fresh.body.bill.discountPaise, fresh.body.bill.totalPaise], [5000, 34800]);
});

test('admin-set coupon limits are enforced per customer', async () => {
  const made = await c.api.post('/v1/admin/coupons').set(bearer(admin)).send({ code: 'ONCE20', title: '₹20 off once', kind: 'flat', value: 2000, minOrderPaise: 5000, perCustomerLimit: 1 });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const u = await c.customer('9100000008');
  assert.equal((await c.order(u.token, [{ variantId: box, quantity: 1 }], { couponCode: 'ONCE20' })).body.bill.discountPaise, 2000);
  assert.equal((await c.order(u.token, [{ variantId: box, quantity: 1 }], { couponCode: 'ONCE20' })).body.error.code, 'coupon_used');
  await c.api.patch(`/v1/admin/coupons/${made.body.id}`).set(bearer(admin)).send({ active: false });
  const other = await c.customer('9100000009');
  assert.equal((await c.order(other.token, [{ variantId: box, quantity: 1 }], { couponCode: 'ONCE20' })).body.error.code, 'coupon_invalid');
});

test('a repeated checkout request never creates a second order', async () => {
  const u = await c.customer('9100000010');
  const addressId = await c.address(u.token);
  const key = randomBytes(8).toString('hex');
  const send = () => c.api.post('/v1/orders').set(bearer(u.token)).set('idempotency-key', key).send({ items: [{ variantId: piece, quantity: 5 }], addressId, paymentMethod: 'upi' });
  const [a, b, d] = await Promise.all([send(), send(), send()]);
  assert.deepEqual([a.status, b.status, d.status], [201, 201, 201]);
  assert.equal(new Set([a.body.id, b.body.id, d.body.id]).size, 1);
  assert.equal((await c.api.get('/v1/orders').set(bearer(u.token))).body.length, 1);
  const missing = await c.api.post('/v1/orders').set(bearer(u.token)).send({ items: [{ variantId: piece, quantity: 5 }], addressId, paymentMethod: 'upi' });
  assert.equal(missing.body.error.code, 'idempotency_key_required');
});

test('cash on delivery and someone else\'s address are refused', async () => {
  const u = await c.customer('9100000011');
  const other = await c.customer('9100000012');
  const otherAddress = await c.address(other.token);
  assert.equal((await c.order(u.token, [{ variantId: piece, quantity: 1 }], { paymentMethod: 'cod' })).body.error.code, 'payment_method_unavailable');
  assert.equal((await c.order(u.token, [{ variantId: piece, quantity: 1 }], { addressId: otherAddress })).body.error.code, 'address_invalid');
});

test('two customers cannot both buy the last pack', async () => {
  const p = await c.api.post('/v1/admin/products').set(bearer(admin)).send({
    slug: 'last-one', name: 'Last One', categorySlug: 'fruits', subcategorySlug: 'daily', stockUnit: 'g', openingStock: 500,
    variants: [{ label: '500 g', stockUsage: 500, pricePaise: 4000, mrpPaise: 4000 }, { label: '250 g', stockUsage: 250, pricePaise: 2200, mrpPaise: 2200 }] });
  const big = await c.variant('last-one', '500 g');
  const shown = (await c.api.get('/v1/products/last-one')).body.variants.map((v: any) => [v.label, v.maxQuantity]);
  assert.deepEqual(shown, [['500 g', 1], ['250 g', 2]], 'pack sizes share one stock: 500 g left is two 250 g packs or one 500 g pack');
  const seen = (await c.api.get('/v1/products/last-one')).body;
  assert.deepEqual([seen.available, seen.variants.map((v: any) => v.stockUsage)], [500, [500, 250]]);
  const greedy = await c.customer('9100000099'); await c.address(greedy.token);
  const half = await c.variant('last-one', '250 g');
  const mixed = await c.order(greedy.token, [{ variantId: big, quantity: 1 }, { variantId: half, quantity: 1 }]);
  assert.equal(mixed.body.error.code, 'insufficient_stock', 'pack sizes together may not pass the stock');
  const a = await c.customer('9100000013'); const b = await c.customer('9100000014');
  await c.address(a.token); await c.address(b.token);
  const [ra, rb] = await Promise.all([c.order(a.token, [{ variantId: big, quantity: 1 }]), c.order(b.token, [{ variantId: big, quantity: 1 }])]);
  assert.deepEqual([ra.status, rb.status].sort(), [201, 409]);
  const loser = ra.status === 409 ? ra : rb;
  assert.equal(loser.body.error.code, 'insufficient_stock');
  assert.equal(loser.body.error.details.items[0].maxQuantity, 0);
  assert.deepEqual(await stock(p.body.id), { on_hand: 500, reserved: 500 });
  const now = (await c.api.get('/v1/products/last-one')).body;
  assert.equal(now.inStock, false);
});

// ---------- forgot to add something ----------
test('items can be added within 30 minutes at no extra delivery fee, and not after', async () => {
  const u = await c.customer('9100000015');
  const o = await c.order(u.token, [{ variantId: piece, quantity: 45 }]);
  assert.equal(o.body.bill.deliveryFeePaise, 2500);
  const window = (new Date(o.body.addItemsUntil).getTime() - new Date(o.body.placedAt).getTime()) / 60000;
  assert.equal(window, 30);
  const q = await c.api.post('/v1/orders/quote').set(bearer(u.token)).send({ items: [{ variantId: piece, quantity: 18 }], addToOrderId: o.body.id });
  assert.deepEqual([q.body.subtotalPaise, q.body.deliveryFeePaise, q.body.totalPaise], [1800, 0, 1800]);
  const withCoupon = await c.api.post('/v1/orders/quote').set(bearer(u.token)).send({ items: [{ variantId: piece, quantity: 18 }], addToOrderId: o.body.id, couponCode: 'ROCKS10' });
  assert.equal(withCoupon.body.error.code, 'coupon_not_allowed');
  const key = randomBytes(8).toString('hex');
  const add = () => c.api.post(`/v1/orders/${o.body.id}/additions`).set(bearer(u.token)).set('idempotency-key', key).send({ items: [{ variantId: piece, quantity: 18 }], paymentMethod: 'upi' });
  const added = await add();
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.deepEqual(added.body.bill, { subtotalPaise: 6300, deliveryFeePaise: 2500, charges: [], discountPaise: 0, totalPaise: 8800, couponCode: null });
  assert.deepEqual(added.body.items.map((i: any) => [i.quantity, i.addedLater]), [[45, false], [18, true]]);
  assert.equal((await add()).body.bill.totalPaise, 8800, 'the same request twice adds the items once');
  // a stranger cannot add to this order
  const other = await c.customer('9100000016');
  const foreign = await c.api.post(`/v1/orders/${o.body.id}/additions`).set(bearer(other.token)).set('idempotency-key', 'abcdefgh1').send({ items: [{ variantId: piece, quantity: 1 }], paymentMethod: 'upi' });
  assert.equal(foreign.status, 404);
  // one second before the end is still allowed; at the end it is closed
  await c.owner.query(`UPDATE orders SET placed_at = now() - interval '29 minutes 59 seconds', add_items_until = now() + interval '1 second' WHERE id=$1`, [o.body.id]);
  assert.equal((await c.api.get(`/v1/orders/${o.body.id}`).set(bearer(u.token))).body.canAddItems, true);
  await c.owner.query(`UPDATE orders SET placed_at = now() - interval '30 minutes', add_items_until = now() WHERE id=$1`, [o.body.id]);
  assert.equal((await c.api.get(`/v1/orders/${o.body.id}`).set(bearer(u.token))).body.canAddItems, false);
  const late = await c.api.post(`/v1/orders/${o.body.id}/additions`).set(bearer(u.token)).set('idempotency-key', 'late-key-1').send({ items: [{ variantId: piece, quantity: 1 }], paymentMethod: 'upi' });
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'add_items_closed');
});

// ---------- own orders only, cancel ----------
test('a customer can never see or cancel another customer\'s order', async () => {
  const a = await c.customer('9100000017'); const b = await c.customer('9100000018');
  const o = await c.order(a.token, [{ variantId: piece, quantity: 3 }]);
  assert.equal((await c.api.get(`/v1/orders/${o.body.id}`).set(bearer(b.token))).status, 404);
  assert.deepEqual((await c.api.get('/v1/orders').set(bearer(b.token))).body, []);
  assert.equal((await c.api.get(`/v1/orders/${o.body.id}`).set(bearer(a.token))).body.status, 'placed');
  assert.equal((await c.api.get('/v1/orders/not-a-uuid').set(bearer(a.token))).status, 400);
});

test('cancelling gives the stock back, frees the coupon and cannot be done twice over', async () => {
  const u = await c.customer('9100000019');
  const before = await stock(testProductId);
  const o = await c.order(u.token, [{ variantId: box, quantity: 3 }], { couponCode: 'FIRST100' });
  assert.equal((await stock(testProductId)).reserved, before.reserved + 30);
  const cancelled = await c.api.post(`/v1/admin/orders/${o.body.id}/cancel`).set(bearer(await c.admin())).send({});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'cancelled');
  assert.equal(cancelled.body.canAddItems, false);
  assert.deepEqual(await stock(testProductId), before);
  assert.equal((await c.api.post(`/v1/orders/${o.body.id}/cancel`).set(bearer(u.token))).status, 403, 'customers cannot cancel');
  assert.equal((await c.api.post(`/v1/admin/orders/${o.body.id}/cancel`).set(bearer(await c.admin())).send({})).status, 200);
  assert.deepEqual(await stock(testProductId), before, 'a second cancel releases nothing more');
  const retry = await c.order(u.token, [{ variantId: box, quantity: 3 }], { couponCode: 'FIRST100' });
  assert.equal(retry.body.bill.discountPaise, 10000, 'a cancelled order does not use up the first-order coupon');
  const add = await c.api.post(`/v1/orders/${o.body.id}/additions`).set(bearer(u.token)).set('idempotency-key', 'after-cancel').send({ items: [{ variantId: piece, quantity: 1 }], paymentMethod: 'upi' });
  assert.equal(add.body.error.code, 'add_items_closed');
});

test('a product switched off by the admin can no longer be ordered', async () => {
  const u = await c.customer('9100000020');
  const p = await c.api.post('/v1/admin/products').set(bearer(admin)).send({
    slug: 'gone-item', name: 'Gone Item', categorySlug: 'rice', subcategorySlug: 'basmati', stockUnit: 'piece', openingStock: 10,
    variants: [{ label: '1 pc', stockUsage: 1, pricePaise: 1000, mrpPaise: 1000 }] });
  const v = await c.variant('gone-item', '1 pc');
  assert.equal((await c.api.patch(`/v1/admin/products/${p.body.id}`).set(bearer(admin)).send({ active: false })).status, 200);
  assert.equal((await c.api.get('/v1/products/gone-item')).status, 404);
  assert.equal((await c.order(u.token, [{ variantId: v, quantity: 1 }])).body.error.code, 'items_unavailable');
});

test('more checkouts at once than database connections still all finish', async () => {
  const v = (await c.api.get('/v1/products/potato')).body.variants[0].id;
  const people = [];
  for (let i = 0; i < 14; i++) { const p = await c.customer(`98222000${String(i).padStart(2, '0')}`); await c.address(p.token); people.push(p); }
  const done = await Promise.all(people.map((p) => c.order(p.token, [{ variantId: v, quantity: 1 }])));
  assert.deepEqual(done.map((r) => r.status), people.map(() => 201));
});

test('a dropped database connection does not stop the API', async () => {
  await c.api.get('/v1/health');
  await c.owner.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename='rc_api' AND datname=current_database()`);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await c.api.get('/v1/health')).status, 200);
});
