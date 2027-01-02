// Signs in and places one unpaid order with a made-up customer on a rehearsal copy. Run on the server as root:
//   sudo node deploy/aws/try-order.js
// Refuses to run unless the running API uses the database on this machine, and pushes, alerts and SMS are off.
// Clear the test data afterwards with the next import (REPLACE=yes). Prints no secrets.
const fs = require('fs'); const { execSync } = require('child_process'); const { createRequire } = require('module');
const API = 'http://127.0.0.1:3000/v1'; const PHONE = '+12025550123'; // a number range reserved for fiction
// 'upi' only creates an unpaid order: Razorpay is contacted later, by the separate checkout call, which this never makes.
const METHOD = process.env.METHOD || 'upi';
const sh = (c) => execSync(c, { encoding: 'utf8' }).trim();
const stop = (m) => { console.log(`STOP  ${m}`); process.exit(1); };
const ok = (m) => console.log(`ok    ${m}`);

const pid = sh('systemctl show -p MainPID --value rockscart-api');
const env = Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
if (new URL(env.DATABASE_URL).hostname !== '127.0.0.1') stop('the API does not use the local database');
if (env.OUTBOX_WORKER !== 'false') stop('notifications are on');
for (const k of ['MSG91_AUTH_KEY', 'TWOFACTOR_API_KEY', 'SMS_WEBHOOK_URL']) if (env[k]) stop(`${k} is set, so a real SMS could go out`);
if (env.STORAGE_DRIVER !== 'local') stop('pictures are not on this server');
ok('safe: local database, no pushes, no SMS');

async function call(method, path, body, token, extra = {}) {
  const r = await fetch(API + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => null);
  return { status: r.status, body: j };
}
const need = (r, want, what) => { if (r.status !== want) stop(`${what}: ${r.status} ${JSON.stringify(r.body?.error ?? r.body)?.slice(0, 300)}`); ok(what); return r.body; };

(async () => {
  const q = need(await call('POST', '/auth/otp/request', { phone: PHONE }), 200, 'login code created');
  if (!q.devCode) stop('no code returned, and no SMS provider: phone sign-in by code cannot work');
  const wrong = await call('POST', '/auth/otp/verify', { phone: PHONE, code: q.devCode === '000000' ? '111111' : '000000' });
  if (wrong.status < 400) stop('a wrong code was accepted'); ok('wrong code refused');
  const s = need(await call('POST', '/auth/otp/verify', { phone: PHONE, code: q.devCode }), 200, 'phone sign-in');
  const t = s.accessToken; const me = need(await call('GET', '/me', null, t), 200, 'account opens');
  need(await call('PATCH', '/me', { name: 'AWS Test', email: 'aws-test@example.com' }, t), 200, 'profile saved');
  const areas = need(await call('GET', '/delivery-areas'), 200, 'delivery areas');
  const a = need(await call('POST', '/me/addresses', { label: 'Home', recipientName: 'AWS Test', phone: PHONE, house: 'Test 1', societyId: areas[0].societies[0].id }, t), 201, 'address saved');
  const list = need(await call('GET', '/products?limit=100'), 200, 'products'); const products = list.items ?? list;
  let order;
  for (const p of products) for (const v of p.variants ?? []) {
    if (order) break;
    const items = [{ variantId: v.id, quantity: 1 }];
    const quote = await call('POST', '/orders/quote', { items }, t); if (quote.status !== 200) continue;
    const key = { 'idempotency-key': `aws-test-${Date.now()}` }; const body = { items, addressId: a.id, paymentMethod: METHOD };
    const r = await call('POST', '/orders', body, t, key); if (r.status !== 201) { order = r; continue; }
    const again = await call('POST', '/orders', body, t, key);
    if (again.body?.id !== r.body.id) stop('a repeated request made a second order');
    order = r;
  }
  if (!order) stop('no product could be ordered (out of stock?)');
  const o = need(order, 201, 'unpaid order placed once, even when sent twice');
  need(await call('GET', `/orders/${o.id}`, null, t), 200, `order #${o.orderNumber ?? '?'} opens, status ${o.status}`);
  const bad = await call('POST', '/auth/firebase', { idToken: 'x'.repeat(200) });
  if (bad.status !== 401) stop(`a fake Firebase sign-in gave ${bad.status}`); ok('fake Firebase sign-in refused');
  // The Firebase key still works: ask Google for a token only, nothing is sent to anyone.
  const sa = JSON.parse(Buffer.from(env.FIREBASE_SERVICE_ACCOUNT_JSON, 'base64').toString());
  const jwt = createRequire('/opt/rockscart/api/package.json')('jsonwebtoken'); const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 600 }, sa.private_key, { algorithm: 'RS256' });
  const g = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
  if (!g.ok) stop(`Google refused the Firebase key (${g.status})`); ok('Firebase key accepted by Google');
  const sql = (x) => sh(`sudo -u postgres psql -d rockscart -Atc "${x}"`);
  ok(`messages queued and not sent: ${sql(`SELECT count(*) FROM rockscart.notification_outbox b JOIN rockscart.notifications n ON n.id=b.notification_id WHERE n.order_id='${o.id}' AND b.channel<>'in_app' AND b.state='pending'`)}, sent: ${sql(`SELECT count(*) FROM rockscart.notification_outbox b JOIN rockscart.notifications n ON n.id=b.notification_id WHERE n.order_id='${o.id}' AND b.channel<>'in_app' AND b.state='sent'`)}`);
  console.log('ALL PASSED');
})().catch((e) => stop(e.message));
