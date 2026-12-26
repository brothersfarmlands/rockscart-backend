import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Ctx, PNG, bearer, setup } from './helpers';

let c: Ctx;
let admin: string;
const get = (path: string, token = admin) => c.api.get(`/v1/admin/${path}`).set(bearer(token));
const post = (path: string, body: object = {}) => c.api.post(`/v1/admin/${path}`).set(bearer(admin)).send(body);
const patch = (path: string, body: object) => c.api.patch(`/v1/admin/${path}`).set(bearer(admin)).send(body);
const del = (path: string, token = admin) => c.api.delete(`/v1/admin/${path}`).set(bearer(token));
const upload = async (purpose: string) => (await c.api.post('/v1/admin/media').set(bearer(admin)).field('purpose', purpose)
  .attach('file', PNG, { filename: 'p.png', contentType: 'image/png' })).body.id as string;
const newProduct = async (slug: string, extra: object = {}) => {
  const r = await post('products', { slug, name: `Item ${slug}`, categorySlug: 'fruits', subcategorySlug: 'daily', stockUnit: 'piece', lowStockLimit: 5, openingStock: 40,
    variants: [{ label: '1 pc', stockUsage: 1, pricePaise: 2000, mrpPaise: 2500 }, { label: '2 pcs', stockUsage: 2, pricePaise: 3800, mrpPaise: 5000 }], ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id as string;
};
const chat = async (message: string) => (await c.api.post('/v1/chat').send({ message })).body;

before(async () => { c = await setup(); admin = await c.admin(); });
after(async () => { await c.close(); });

test('only the Super Admin can use the management functions', async () => {
  const customer = await c.customer('9300000001');
  const rider = await post('riders', { name: 'Ravi', email: 'ravi2@rockscart.test', password: 'rider-password-1' });
  const riderToken = (await c.api.post('/v1/auth/staff/login').send({ email: 'ravi2@rockscart.test', password: 'rider-password-1' })).body.accessToken;
  assert.equal(rider.status, 201);
  for (const token of [customer.token, riderToken]) {
    for (const path of ['categories', 'chatbot-rules', 'audit-log', 'reports/sales', 'variety-groups', 'pages', 'settings', 'media', `customers/${customer.id}`]) {
      assert.equal((await get(path, token)).status, 403, path);
    }
    assert.equal((await c.api.post('/v1/admin/categories').set(bearer(token)).send({ slug: 'x', name: 'X' })).status, 403);
    assert.equal((await del(`banners/${customer.id}`, token)).status, 403);
  }
  assert.equal((await c.api.get('/v1/admin/categories')).status, 401);
});

test('the admin adds a category with sub-categories and customers see it', async () => {
  const picture = await upload('category');
  const bad = await post('categories', { slug: 'dairy', name: 'Dairy', imageId: await upload('product') });
  assert.equal(bad.body.error.code, 'image_invalid');
  const cat = await post('categories', { slug: 'dairy', name: 'Dairy', tagline: 'Fresh every morning', tone: 'leaf', imageId: picture, sortOrder: 50 });
  assert.equal(cat.status, 201, JSON.stringify(cat.body));
  assert.equal((await post('categories', { slug: 'dairy', name: 'Again' })).body.error.code, 'category_exists');
  const sub = await post(`categories/${cat.body.id}/subcategories`, { slug: 'milk', name: 'Milk' });
  assert.equal(sub.status, 201);
  assert.equal((await post(`categories/${cat.body.id}/subcategories`, { slug: 'milk', name: 'Milk 2' })).body.error.code, 'subcategory_exists');
  await newProduct('toned-milk', { categorySlug: 'dairy', subcategorySlug: 'milk' });

  const seen = (await c.api.get('/v1/categories')).body.find((x: any) => x.slug === 'dairy');
  assert.equal(seen.name, 'Dairy');
  assert.match(seen.image, /^http:\/\/media\.test\/media\//);
  assert.deepEqual(seen.subcategories.map((s: any) => [s.slug, s.productCount]), [['milk', 1]]);

  assert.equal((await patch(`categories/${cat.body.id}`, { name: 'Dairy & Eggs', tagline: 'Farm fresh' })).status, 200);
  assert.equal((await patch(`subcategories/${sub.body.id}`, { name: 'Milk & Curd' })).status, 200);
  const mine = (await get('categories')).body.find((x: any) => x.slug === 'dairy');
  assert.equal(mine.name, 'Dairy & Eggs');
  assert.equal(mine.subcategories[0].name, 'Milk & Curd');
  assert.equal(mine.productCount, 1);
});

test('switching a category or sub-category off hides its products and stops orders for them', async () => {
  const cat = await post('categories', { slug: 'bakery', name: 'Bakery' });
  const sub = await post(`categories/${cat.body.id}/subcategories`, { slug: 'bread', name: 'Bread' });
  await newProduct('brown-bread', { categorySlug: 'bakery', subcategorySlug: 'bread' });
  const variant = await c.variant('brown-bread', '1 pc');
  const u = await c.customer('9300000002');

  await patch(`subcategories/${sub.body.id}`, { active: false });
  assert.equal((await c.api.get('/v1/products/brown-bread')).status, 404);
  assert.deepEqual((await c.api.get('/v1/categories')).body.find((x: any) => x.slug === 'bakery').subcategories, []);
  assert.equal((await c.order(u.token, [{ variantId: variant, quantity: 1 }])).body.error.code, 'items_unavailable');
  assert.equal((await get('categories')).body.find((x: any) => x.slug === 'bakery').subcategories[0].active, false, 'the admin still sees it');

  await patch(`subcategories/${sub.body.id}`, { active: true });
  await patch(`categories/${cat.body.id}`, { active: false });
  assert.equal((await c.api.get('/v1/categories')).body.some((x: any) => x.slug === 'bakery'), false);
  assert.equal((await c.api.get('/v1/products/brown-bread')).status, 404);

  await patch(`categories/${cat.body.id}`, { active: true });
  assert.equal((await c.order(u.token, [{ variantId: variant, quantity: 1 }])).status, 201);
});

test('a category or sub-category with products cannot be deleted; an empty one can', async () => {
  const cat = await post('categories', { slug: 'snacks', name: 'Snacks' });
  const sub = await post(`categories/${cat.body.id}/subcategories`, { slug: 'chips', name: 'Chips' });
  const empty = await post(`categories/${cat.body.id}/subcategories`, { slug: 'nuts', name: 'Nuts' });
  const productId = await newProduct('potato-chips', { categorySlug: 'snacks', subcategorySlug: 'chips' });
  assert.equal((await del(`subcategories/${sub.body.id}`)).body.error.code, 'subcategory_in_use');
  assert.equal((await del(`categories/${cat.body.id}`)).body.error.code, 'category_in_use');
  assert.equal((await del(`subcategories/${empty.body.id}`)).status, 204);
  assert.equal((await del(`products/${productId}`)).status, 204);
  assert.equal((await del(`categories/${cat.body.id}`)).status, 204);
  assert.equal((await get('categories')).body.some((x: any) => x.slug === 'snacks'), false);
  assert.equal((await del(`categories/${cat.body.id}`)).status, 404);
});

test('a product can be moved to another sub-category, but never into a mismatched one', async () => {
  const id = await newProduct('move-me');
  assert.equal((await patch(`products/${id}`, { categorySlug: 'vegetables' })).body.error.code, 'invalid_input');
  assert.equal((await patch(`products/${id}`, { categorySlug: 'vegetables', subcategorySlug: 'citrus' })).body.error.code, 'subcategory_invalid');
  assert.equal((await patch(`products/${id}`, { categorySlug: 'fruits', subcategorySlug: 'citrus' })).status, 200);
  const seen = (await c.api.get('/v1/products/move-me')).body;
  assert.equal(seen.category, 'fruits');
  assert.equal(seen.subcategory, 'citrus');
});

test('the product edit screen gets every field, including switched-off pack sizes', async () => {
  const image = await upload('product');
  const id = await newProduct('full-view', { localName: 'Poora', description: 'All of it', keywords: ['poora'], imageIds: [image], varietyGroup: 'Full Views' });
  const variantId = await c.variant('full-view', '2 pcs');
  await patch(`variants/${variantId}`, { active: false });
  const p = (await get(`products/${id}`)).body;
  assert.equal(p.localName, 'Poora');
  assert.equal(p.description, 'All of it');
  assert.equal(p.varietyGroup, 'Full Views');
  assert.deepEqual(p.images.map((i: any) => i.id), [image]);
  assert.deepEqual(p.variants.map((v: any) => [v.label, v.active]), [['1 pc', true], ['2 pcs', false]]);
  assert.deepEqual(p.stock, { onHand: 40, reserved: 0, available: 40, isLowStock: false });
  assert.equal(p.everOrdered, false);
  assert.equal((await get('products/00000000-0000-4000-8000-000000000000')).status, 404);
  const library = (await get('media?purpose=product')).body;
  assert.ok(library.some((m: any) => m.id === image && m.url.startsWith('http://media.test/media/')));
});

test('a product that was never ordered can be deleted completely; one that was ordered cannot', async () => {
  const unused = await newProduct('mistake-item', { lowStockLimit: 100 }); // opens a low-stock alert straight away
  const u = await c.customer('9300000003');
  await c.api.post('/v1/me/wishlist').set(bearer(u.token)).send({ productId: unused });
  assert.equal((await del(`products/${unused}`)).status, 204);
  assert.equal((await c.api.get('/v1/products/mistake-item')).status, 404);
  assert.equal((await get(`products/${unused}`)).status, 404);
  for (const table of ['inventory', 'inventory_movements', 'low_stock_alerts', 'product_variants', 'wishlists']) {
    assert.equal((await c.owner.query(`SELECT count(*)::int AS n FROM ${table} WHERE product_id=$1`, [unused])).rows[0].n, 0, table);
  }

  const sold = await newProduct('sold-item');
  const o = await c.order(u.token, [{ variantId: await c.variant('sold-item', '1 pc'), quantity: 1 }]);
  assert.equal(o.status, 201);
  const refused = await del(`products/${sold}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'product_in_use');
  assert.equal((await c.api.get('/v1/products/sold-item')).status, 200, 'still on sale');
  assert.equal((await patch(`products/${sold}`, { active: false })).status, 200);
  assert.equal((await c.api.get('/v1/products/sold-item')).status, 404, 'switched off instead');
  assert.equal((await c.api.get(`/v1/orders/${o.body.id}`).set(bearer(u.token))).body.items[0].name, 'Item sold-item', 'the past order is untouched');
});

test('pack sizes: an unused one can be deleted, a sold one or the last one cannot', async () => {
  const id = await newProduct('packs-item');
  const one = await c.variant('packs-item', '1 pc');
  const two = await c.variant('packs-item', '2 pcs');
  const u = await c.customer('9300000004');
  assert.equal((await c.order(u.token, [{ variantId: one, quantity: 1 }])).status, 201);
  assert.equal((await del(`variants/${one}`)).body.error.code, 'variant_in_use');
  assert.equal((await del(`variants/${two}`)).status, 204);
  assert.deepEqual((await c.api.get('/v1/products/packs-item')).body.variants.map((v: any) => v.label), ['1 pc']);
  assert.equal((await del(`variants/${one}`)).body.error.code, 'last_variant');
  assert.equal((await get(`products/${id}`)).body.everOrdered, true);
});

test('coupons and banners can be deleted, except a coupon customers already used', async () => {
  const fresh = await post('coupons', { code: 'DELETE10', title: '₹10 off', kind: 'flat', value: 1000, minOrderPaise: 0 });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  assert.equal((await del(`coupons/${fresh.body.id}`)).status, 204);
  assert.equal((await c.api.get('/v1/coupons')).body.some((x: any) => x.code === 'DELETE10'), false);

  const used = await post('coupons', { code: 'USED10', title: '₹10 off', kind: 'flat', value: 1000, minOrderPaise: 0 });
  await newProduct('coupon-item');
  const u = await c.customer('9300000005');
  const o = await c.order(u.token, [{ variantId: await c.variant('coupon-item', '1 pc'), quantity: 1 }], { couponCode: 'USED10' });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  assert.equal((await del(`coupons/${used.body.id}`)).body.error.code, 'coupon_in_use');
  assert.equal((await patch(`coupons/${used.body.id}`, { active: false })).status, 200);

  const image = await upload('banner');
  const banner = await post('banners', { title: 'Weekend Sale', imageId: image, tone: 'sun' });
  assert.equal(banner.status, 201, JSON.stringify(banner.body));
  assert.ok((await c.api.get('/v1/banners?placement=home')).body.some((b: any) => b.title === 'Weekend Sale'));
  assert.equal((await del(`banners/${banner.body.id}`)).status, 204);
  assert.equal((await c.api.get('/v1/banners?placement=home')).body.some((b: any) => b.title === 'Weekend Sale'), false);
  assert.equal((await del(`banners/${banner.body.id}`)).status, 404);
});

test('"More types of…" groups can be created, changed and removed after products exist', async () => {
  const a = await newProduct('desi-lemon'); const b = await newProduct('seedless-lemon'); const d = await newProduct('sweet-lime');
  const g = await post('variety-groups', { name: 'Lemon', productIds: [a, b] });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  assert.equal((await post('variety-groups', { name: 'Lemon' })).body.error.code, 'variety_group_exists');
  let page = (await c.api.get('/v1/products/desi-lemon')).body;
  assert.equal(page.varieties.name, 'Lemon');
  assert.deepEqual(page.varieties.products.map((p: any) => p.slug), ['seedless-lemon']);

  // the list sent replaces the group's members
  assert.equal((await patch(`variety-groups/${g.body.id}`, { name: 'Lemon & Lime', productIds: [a, d] })).status, 200);
  page = (await c.api.get('/v1/products/desi-lemon')).body;
  assert.deepEqual(page.varieties.products.map((p: any) => p.slug), ['sweet-lime']);
  assert.equal((await get(`products/${b}`)).body.varietyGroup, null);
  // one product can also be moved from its own edit screen
  assert.equal((await patch(`products/${b}`, { varietyGroup: 'Lemon & Lime' })).status, 200);
  assert.equal((await get('variety-groups')).body.find((x: any) => x.id === g.body.id).products.length, 3);
  assert.equal((await patch(`products/${b}`, { varietyGroup: null })).status, 200);

  assert.equal((await del(`variety-groups/${g.body.id}`)).status, 204);
  assert.deepEqual((await c.api.get('/v1/products/desi-lemon')).body.varieties, { name: '', products: [] });
});

test('the admin edits the chat answers and customers get the new wording', async () => {
  const list = (await get('chatbot-rules')).body;
  assert.ok(list.placeholders.includes('delivery_fee') && list.actions.includes('orders'));
  const delivery = list.rules.find((r: any) => r.topic === 'delivery');
  assert.ok(delivery.matchTerms.includes('deliver'));

  assert.equal((await patch(`chatbot-rules/${delivery.id}`, { reply: 'We charge {delivery_fee} below {free_delivery_min}. Ask {manager}.' })).body.error.code, 'invalid_input');
  assert.equal((await patch(`chatbot-rules/${delivery.id}`, { reply: 'Delivery costs {delivery_fee} below {free_delivery_min}.\nWe deliver 7 am to 9 pm.' })).status, 200);
  assert.equal((await chat('what are your delivery charges?')).text, 'Delivery costs ₹25 below ₹199.\nWe deliver 7 am to 9 pm.');

  const made = await post('chatbot-rules', { topic: 'timings', matchTerms: ['Timing', 'open', 'closing'], reply: 'We are open {support_hours}.', action: 'help', priority: 95 });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await post('chatbot-rules', { topic: 'timings', matchTerms: ['shop'], reply: 'x' })).body.error.code, 'chat_rule_exists');
  const answer = await chat('What are your timings');
  assert.equal(answer.text, 'We are open 7 am – 11 pm.');
  assert.deepEqual(answer.links, [{ label: 'Help & Support', screen: 'help' }]);

  await patch(`chatbot-rules/${made.body.id}`, { active: false });
  assert.notEqual((await chat('What are your timings')).text, 'We are open 7 am – 11 pm.');
  assert.equal((await del(`chatbot-rules/${made.body.id}`)).status, 204);
  assert.equal((await get('chatbot-rules')).body.rules.some((r: any) => r.topic === 'timings'), false);
});

test('pages: the admin sees drafts, customers only see published pages, and a page can be removed', async () => {
  await c.api.put('/v1/admin/pages/about').set(bearer(admin)).send({ title: 'About RocksCart', body: 'Freshness at your doorstep', published: true });
  await c.api.put('/v1/admin/pages/terms').set(bearer(admin)).send({ title: 'Terms', body: 'Draft terms', published: false });
  assert.deepEqual((await get('pages')).body.map((p: any) => [p.slug, p.published, p.updatedBy]), [['about', true, 'Owner'], ['terms', false, 'Owner']]);
  assert.equal((await get('pages/terms')).body.body, 'Draft terms');
  assert.equal((await c.api.get('/v1/pages/terms')).status, 404);
  assert.equal((await c.api.get('/v1/pages/about')).status, 200);
  assert.equal((await del('pages/about')).status, 204);
  assert.equal((await c.api.get('/v1/pages/about')).status, 404);
  await c.api.put('/v1/admin/settings/support').set(bearer(admin)).send({ value: { hours: '6 am – 10 pm', phone: '+911234567890', email: null } });
  const settings = (await get('settings')).body;
  assert.equal(settings.support.value.hours, '6 am – 10 pm');
  assert.ok(Array.isArray(settings.popular_searches.value));
});

test('a customer page shows their addresses and orders', async () => {
  await newProduct('customer-item');
  const u = await c.customer('9300000006', true);
  const o = await c.order(u.token, [{ variantId: await c.variant('customer-item', '2 pcs'), quantity: 1 }]);
  const view = (await get(`customers/${u.id}`)).body;
  assert.equal(view.phone, '+919300000006');
  assert.equal(view.whatsappOptIn, true);
  assert.equal(view.addresses[0].city, 'Faridabad');
  assert.deepEqual(view.recentOrders.map((x: any) => [x.id, x.status, x.totalPaise]), [[o.body.id, 'placed', 6300]]);
  const staffId = (await get('staff')).body[0].id;
  assert.equal((await get(`customers/${staffId}`)).status, 404, 'staff accounts are not customers');
});

test('the history shows who changed what, newest first, and never a password', async () => {
  const rider = await post('riders', { name: 'Audit Rider', email: 'audit@rockscart.test', password: 'super-secret-pass-1' });
  await patch(`accounts/${rider.body.id}`, { password: 'another-secret-pass-2' });
  const cat = await post('categories', { slug: 'audit-cat', name: 'Audit Cat' });
  await del(`categories/${cat.body.id}`);
  const log = (await get('audit-log?limit=200')).body;
  assert.ok(log.total >= 4);
  assert.deepEqual(log.items.slice(0, 2).map((x: any) => x.action), ['category.delete', 'category.create']);
  assert.equal(log.items[0].actor.name, 'Owner');
  assert.equal(log.items[0].changes.slug, 'audit-cat');
  assert.ok(!JSON.stringify(log).includes('secret-pass'), 'no password in the history');
  const onlyCategory = (await get(`audit-log?entityType=category&entityId=${cat.body.id}`)).body;
  assert.equal(onlyCategory.total, 2);
  assert.equal((await get('audit-log?from=2000-01-01&to=2000-01-31')).body.total, 0);
  // the history itself cannot be changed through the API login
  await assert.rejects(c.app.get(require('../db').Db).query(`DELETE FROM audit_logs`), /permission denied/);
});

test('the sales report adds up orders by day, product and category, leaving cancelled orders out of sales', async () => {
  const before = (await get('reports/sales')).body;
  await newProduct('report-apple');
  await newProduct('report-rice', { categorySlug: 'rice', subcategorySlug: 'basmati' });
  const u = await c.customer('9300000007');
  const apple = await c.variant('report-apple', '1 pc'); const rice = await c.variant('report-rice', '2 pcs');
  const a = await c.order(u.token, [{ variantId: apple, quantity: 3 }, { variantId: rice, quantity: 5 }]); // 6000 + 19000 = 25000, free delivery
  const b = await c.order(u.token, [{ variantId: apple, quantity: 2 }]);                                    // 4000 + 2500 delivery
  const x = await c.order(u.token, [{ variantId: rice, quantity: 1 }]);                                     // cancelled below
  for (const o of [a, b, x]) assert.equal(o.status, 201, JSON.stringify(o.body));
  assert.equal((await c.api.post(`/v1/admin/orders/${x.body.id}/cancel`).set(bearer(await c.admin())).send({})).status, 200);

  const r = (await get('reports/sales')).body;
  assert.equal(r.timezone, 'Asia/Kolkata');
  assert.equal(r.days.length, 30);
  assert.equal(r.totals.orders - before.totals.orders, 3);
  assert.equal(r.totals.cancelledOrders - before.totals.cancelledOrders, 1);
  assert.equal(r.totals.salesPaise - before.totals.salesPaise, 25000 + 6500);
  assert.equal(r.totals.deliveryFeesPaise - before.totals.deliveryFeesPaise, 2500);
  assert.equal(r.totals.deliveredSalesPaise, 0, 'nothing has been delivered yet');
  const today = r.days.at(-1);
  assert.equal(today.date, r.to);
  assert.equal(today.orders, r.totals.orders, 'every test order was placed today');
  assert.equal(today.salesPaise, r.totals.salesPaise);
  assert.deepEqual(r.topProducts.find((p: any) => p.name === 'Item report-rice'), { productId: r.topProducts.find((p: any) => p.name === 'Item report-rice').productId, name: 'Item report-rice', packs: 5, salesPaise: 19000 });
  assert.deepEqual([r.topProducts.find((p: any) => p.name === 'Item report-apple').packs, r.topProducts.find((p: any) => p.name === 'Item report-apple').salesPaise], [5, 10000]);
  const riceCat = r.categories.find((x: any) => x.slug === 'rice');
  const riceBefore = before.categories.find((x: any) => x.slug === 'rice')?.salesPaise ?? 0;
  assert.equal(riceCat.salesPaise - riceBefore, 19000);

  const old = (await get('reports/sales?from=2020-01-01&to=2020-01-07')).body;
  assert.equal(old.days.length, 7);
  assert.equal(old.totals.salesPaise, 0);
  assert.equal((await get('reports/sales?from=2026-02-01&to=2026-01-01')).body.error.code, 'invalid_input');
  assert.equal((await get('reports/sales?from=2020-01-01&to=2026-01-01')).body.error.code, 'invalid_input');
  assert.equal((await get('summary')).status, 200);
});
