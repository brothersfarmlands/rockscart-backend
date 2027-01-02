import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { loadConfig } from '../config';
import { Ctx, bearer, setup } from './helpers';

let c: Ctx;
before(async () => { c = await setup(); });
after(async () => { await c.close(); });

test('production refuses demo shortcuts and weak secrets', () => {
  const base = { NODE_ENV: 'production', DATABASE_URL: 'postgres://x', JWT_SECRET: 'j'.repeat(40), OTP_SECRET: 'o'.repeat(40), SMS_WEBHOOK_URL: 'https://sms.example' };
  assert.doesNotThrow(() => loadConfig(base));
  assert.throws(() => loadConfig({ ...base, OTP_EXPOSE_DEV_CODE: 'true' }), /OTP_EXPOSE_DEV_CODE/);
  assert.throws(() => loadConfig({ ...base, ONLINE_PAYMENTS: 'demo' }), /ONLINE_PAYMENTS/);
  assert.throws(() => loadConfig({ ...base, SMS_WEBHOOK_URL: '' }), /SMS provider/);
  assert.throws(() => loadConfig({ ...base, JWT_SECRET: 'short' }), /32 characters/);
});

test('a 10-digit mobile number signs in with its code and becomes a customer only', async () => {
  const r = await c.api.post('/v1/auth/otp/request').send({ phone: '98765 43210' });
  assert.equal(r.status, 200);
  assert.match(r.body.devCode, /^\d{4}$/);
  const v = await c.api.post('/v1/auth/otp/verify').send({ phone: '9876543210', code: r.body.devCode, whatsappOptIn: true });
  assert.equal(v.status, 200);
  assert.equal(v.body.profile.phone, '+919876543210');
  assert.deepEqual(v.body.profile.roles, ['customer']);
  const prefs = await c.api.get('/v1/me/preferences').set(bearer(v.body.accessToken));
  assert.equal(prefs.body.whatsappOptIn, true);
  const consent = await c.owner.query(`SELECT whatsapp_consent_source FROM customer_preferences WHERE account_id=$1`, [v.body.profile.id]);
  assert.equal(consent.rows[0].whatsapp_consent_source, 'login_checkbox');
});

test('the code is stored only as a keyed digest and works once', async () => {
  const r = await c.api.post('/v1/auth/otp/request').send({ phone: '9000000001' });
  const row = (await c.owner.query(`SELECT code_digest FROM otp_challenges WHERE phone_e164='+919000000001'`)).rows[0];
  assert.ok(!row.code_digest.includes(r.body.devCode));
  assert.equal(row.code_digest.length, 64);
  assert.equal((await c.api.post('/v1/auth/otp/verify').send({ phone: '9000000001', code: r.body.devCode })).status, 200);
  const again = await c.api.post('/v1/auth/otp/verify').send({ phone: '9000000001', code: r.body.devCode });
  assert.equal(again.status, 400);
  assert.equal(again.body.error.code, 'otp_invalid');
});

test('a second code cannot be requested straight away', async () => {
  assert.equal((await c.api.post('/v1/auth/otp/request').send({ phone: '9000000002' })).status, 200);
  const r = await c.api.post('/v1/auth/otp/request').send({ phone: '9000000002' });
  assert.equal(r.status, 429);
  assert.equal(r.body.error.code, 'otp_wait');
  assert.ok(r.body.error.details.retryAfterSeconds > 0);
});

test('five wrong tries lock the code, even the right one afterwards', async () => {
  const r = await c.api.post('/v1/auth/otp/request').send({ phone: '9000000003' });
  const wrong = r.body.devCode === '0000' ? '1111' : '0000';
  for (let i = 0; i < 4; i++) assert.equal((await c.api.post('/v1/auth/otp/verify').send({ phone: '9000000003', code: wrong })).body.error.code, 'otp_invalid');
  assert.equal((await c.api.post('/v1/auth/otp/verify').send({ phone: '9000000003', code: wrong })).body.error.code, 'otp_locked');
  const right = await c.api.post('/v1/auth/otp/verify').send({ phone: '9000000003', code: r.body.devCode });
  assert.equal(right.status, 429);
});

test('at most five codes per hour per number', async () => {
  for (let i = 0; i < 5; i++) {
    assert.equal((await c.api.post('/v1/auth/otp/request').send({ phone: '9000000004' })).status, 200);
    await c.owner.query(`UPDATE otp_challenges SET created_at = created_at - interval '2 minutes', expires_at = expires_at - interval '1 minute' WHERE phone_e164='+919000000004'`);
  }
  const r = await c.api.post('/v1/auth/otp/request').send({ phone: '9000000004' });
  assert.equal(r.body.error.code, 'otp_limit');
});

test('a failed SMS says so and allows another try at once; the test shop shows the code instead', async () => {
  const down = { RENFLAIR_API_KEY: 'k', RENFLAIR_API_BASE: 'http://127.0.0.1:1' };
  const live = await setup({ ...down, OTP_EXPOSE_DEV_CODE: 'false' });
  const shop = await setup(down);
  try {
    for (let i = 0; i < 5; i++) {
      const r = await live.api.post('/v1/auth/otp/request').send({ phone: '9000000006' });
      assert.deepEqual([r.status, r.body.error.code], [502, 'otp_send_failed']);
    }
    assert.equal((await live.api.post('/v1/auth/otp/request').send({ phone: '9000000006' })).body.error.code, 'otp_limit');
    const t = await shop.api.post('/v1/auth/otp/request').send({ phone: '9000000006' });
    assert.deepEqual([t.status, t.body.sent], [200, false]);
    assert.equal((await shop.api.post('/v1/auth/otp/verify').send({ phone: '9000000006', code: t.body.devCode })).status, 200);
  } finally {
    await live.close();
    await shop.close();
  }
});

test('invalid phone numbers and unknown fields are rejected', async () => {
  assert.equal((await c.api.post('/v1/auth/otp/request').send({ phone: '12345' })).status, 400);
  assert.equal((await c.api.post('/v1/auth/otp/request').send({ phone: '9876543211', role: 'super_admin' })).status, 400);
});

test('protected routes need a valid token; public catalogue does not', async () => {
  assert.equal((await c.api.get('/v1/me')).status, 401);
  assert.equal((await c.api.get('/v1/me').set(bearer('not-a-token'))).status, 401);
  assert.equal((await c.api.get('/v1/orders')).status, 401);
  assert.equal((await c.api.get('/v1/admin/orders')).status, 401);
  assert.equal((await c.api.get('/v1/categories')).status, 200);
});

test('refresh tokens rotate and logout ends the session at once', async () => {
  const u = await c.customer('9000000005');
  const r = await c.api.post('/v1/auth/refresh').send({ refreshToken: u.refreshToken });
  assert.equal(r.status, 200);
  assert.equal((await c.api.post('/v1/auth/refresh').send({ refreshToken: u.refreshToken })).status, 401, 'old refresh token must not work twice');
  assert.equal((await c.api.get('/v1/me').set(bearer(u.token))).status, 401, 'old access token dies with its session');
  assert.equal((await c.api.get('/v1/me').set(bearer(r.body.accessToken))).status, 200);
  assert.equal((await c.api.post('/v1/auth/logout').set(bearer(r.body.accessToken))).status, 204);
  assert.equal((await c.api.get('/v1/me').set(bearer(r.body.accessToken))).status, 401);
  const stored = (await c.owner.query(`SELECT refresh_token_hash FROM auth_sessions`)).rows;
  assert.ok(stored.every((s) => s.refresh_token_hash !== r.body.refreshToken && s.refresh_token_hash !== u.refreshToken));
});

test('staff sign in with a password; wrong passwords lock the account', async () => {
  const admin = await c.admin();
  const me = await c.api.get('/v1/me').set(bearer(admin));
  assert.deepEqual(me.body.roles, ['super_admin']);
  const hash = (await c.owner.query(`SELECT password_hash FROM accounts WHERE email='owner@rockscart.test'`)).rows[0].password_hash;
  assert.match(hash, /^\$argon2id\$/);
  const unknown = await c.api.post('/v1/auth/staff/login').send({ email: 'nobody@rockscart.test', password: 'whatever-long' });
  const wrong = await c.api.post('/v1/auth/staff/login').send({ email: 'owner@rockscart.test', password: 'wrong-password' });
  assert.equal(unknown.status, 401);
  assert.deepEqual(unknown.body, wrong.body, 'no hint about which emails exist');
  for (let i = 0; i < 4; i++) await c.api.post('/v1/auth/staff/login').send({ email: 'owner@rockscart.test', password: 'wrong-password' });
  const locked = await c.api.post('/v1/auth/staff/login').send({ email: 'owner@rockscart.test', password: 'correct-horse-battery' });
  assert.equal(locked.status, 429);
  await c.owner.query(`UPDATE accounts SET locked_until = now() - interval '1 second' WHERE email='owner@rockscart.test'`);
  assert.equal((await c.api.post('/v1/auth/staff/login').send({ email: 'owner@rockscart.test', password: 'correct-horse-battery' })).status, 200);
});

test('a staff phone number cannot get staff access with an SMS code', async () => {
  const admin = await c.admin();
  const rider = await c.api.post('/v1/admin/riders').set(bearer(admin)).send({ name: 'Ravi', email: 'ravi@rockscart.test', phone: '9000000006', password: 'rider-password-1' });
  assert.equal(rider.status, 201);
  const r = await c.api.post('/v1/auth/otp/request').send({ phone: '9000000006' });
  const v = await c.api.post('/v1/auth/otp/verify').send({ phone: '9000000006', code: r.body.devCode });
  assert.equal(v.status, 403);
  assert.equal(v.body.accessToken, undefined);
});

test('a customer cannot reach admin or rider APIs, and cannot sign in as staff', async () => {
  const u = await c.customer('9000000007');
  for (const path of ['/v1/admin/orders', '/v1/admin/inventory', '/v1/admin/staff', '/v1/admin/customers', '/v1/rider/orders']) {
    assert.equal((await c.api.get(path).set(bearer(u.token))).status, 403, path);
  }
  assert.equal((await c.api.post('/v1/admin/riders').set(bearer(u.token)).send({ name: 'X', email: 'x@x.test', password: 'long-password-1' })).status, 403);
});

test('blocking an account stops its existing tokens immediately', async () => {
  const admin = await c.admin();
  const u = await c.customer('9000000008');
  assert.equal((await c.api.get('/v1/me').set(bearer(u.token))).status, 200);
  assert.equal((await c.api.patch(`/v1/admin/accounts/${u.id}`).set(bearer(admin)).send({ active: false })).status, 200);
  assert.equal((await c.api.get('/v1/me').set(bearer(u.token))).status, 401);
  assert.equal((await c.api.post('/v1/auth/refresh').send({ refreshToken: u.refreshToken })).status, 401);
  const self = (await c.api.get('/v1/me').set(bearer(admin))).body.id;
  assert.equal((await c.api.patch(`/v1/admin/accounts/${self}`).set(bearer(admin)).send({ active: false })).status, 400, 'an admin cannot lock themselves out');
});

test('server errors never leak internals', async () => {
  const r = await c.api.get('/v1/products/%00');
  assert.ok([400, 404].includes(r.status));
  assert.ok(!JSON.stringify(r.body).includes('rockscart.'));
  assert.equal((await c.api.get('/v1/nope')).body.error.code, 'not_found');
});

test('a customer can delete their account; their details are erased and they are signed out', async () => {
  const u = await c.customer('9000000077');
  await c.address(u.token);
  const open = await c.order(u.token, [{ variantId: await c.variant('tomato', '250 g'), quantity: 1 }], { paymentMethod: 'upi' });
  assert.equal(open.status, 201, JSON.stringify(open.body));
  assert.equal((await c.api.delete('/v1/me').set(bearer(u.token))).body.error.code, 'orders_in_progress');
  assert.equal((await c.api.post(`/v1/admin/orders/${open.body.id}/cancel`).set(bearer(await c.admin())).send({})).status, 200);
  assert.equal((await c.api.delete('/v1/me').set(bearer(u.token))).status, 204);
  assert.equal((await c.api.get('/v1/me').set(bearer(u.token))).status, 401);
  const acc = (await c.owner.query(`SELECT phone_e164, display_name, active FROM accounts WHERE id=$1`, [u.id])).rows[0];
  assert.deepEqual(acc, { phone_e164: null, display_name: 'Deleted customer', active: false });
  const snap = (await c.owner.query(`SELECT address_snapshot FROM orders WHERE id=$1`, [open.body.id])).rows[0].address_snapshot;
  assert.equal(snap.phone, undefined);
  assert.equal(snap.recipientName, 'Deleted customer');
  assert.equal((await c.owner.query(`SELECT count(*)::int AS n FROM addresses WHERE account_id=$1`, [u.id])).rows[0].n, 0);
  // The same number can sign up again as a new, empty account.
  await c.owner.query(`DELETE FROM otp_challenges WHERE phone_e164='+919000000077'`);
  const again = await c.customer('9000000077');
  assert.notEqual(again.id, u.id);
});
