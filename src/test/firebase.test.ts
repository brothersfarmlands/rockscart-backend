import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import * as jwt from 'jsonwebtoken';
import { Ctx, bearer, setup } from './helpers';

// Stand-ins for Google's key list, OAuth token endpoint and FCM.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const certPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const PROJECT = 'rockscart-test';
let google: Server; let fcm: { token: string; title: string }[] = [];
let c: Ctx;

const idToken = (claims: Record<string, unknown>, opts: { project?: string; kid?: string } = {}) => jwt.sign(
  { auth_time: Math.floor(Date.now() / 1000) - 5, ...claims }, keyPem,
  { algorithm: 'RS256', keyid: opts.kid ?? 'k1', audience: opts.project ?? PROJECT, issuer: `https://securetoken.google.com/${opts.project ?? PROJECT}`, subject: String(claims.uid ?? 'uid-1'), expiresIn: 600 });

before(async () => {
  google = createServer((req, res) => {
    let raw = ''; req.on('data', (d) => (raw += d));
    req.on('end', () => {
      if (req.url === '/certs') return void res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=3600' }).end(JSON.stringify({ k1: certPem }));
      if (req.url === '/token') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"access_token":"ya29.test","expires_in":3600}');
      if (req.url === `/v1/projects/${PROJECT}/messages:send`) {
        assert.equal(req.headers.authorization, 'Bearer ya29.test');
        const m = JSON.parse(raw).message;
        if (m.token.startsWith('dead')) return void res.writeHead(404).end('{}');
        fcm.push({ token: m.token, title: m.notification.title });
        return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"name":"projects/x/messages/1"}');
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => google.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(google.address() as AddressInfo).port}`;
  c = await setup({
    FIREBASE_PROJECT_ID: PROJECT, FIREBASE_CERTS_URL: `${base}/certs`, GOOGLE_TOKEN_URL: `${base}/token`, FCM_API_BASE: base,
    FIREBASE_SERVICE_ACCOUNT_JSON: Buffer.from(JSON.stringify({ client_email: 'fcm@rockscart-test.iam.gserviceaccount.com', private_key: keyPem })).toString('base64'),
  });
});
after(async () => { await c.close(); await new Promise((r) => google.close(r)); });

test('Firebase phone sign-in creates the same customer as the SMS-code login', async () => {
  const r = await c.api.post('/v1/auth/firebase').send({ idToken: idToken({ uid: 'p1', phone_number: '+919811122233', firebase: { sign_in_provider: 'phone' } }), whatsappOptIn: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.profile.phone, '+919811122233');
  const otp = await c.customer('9811122233');
  assert.equal(otp.id, r.body.profile.id);
});

test('Google sign-in creates an email account; a verified mobile number can then be added once', async () => {
  const g = await c.api.post('/v1/auth/firebase').send({ idToken: idToken({ uid: 'g1', email: 'Asha@Example.com', email_verified: true, name: 'Asha', firebase: { sign_in_provider: 'google.com' } }) });
  assert.equal(g.status, 200, JSON.stringify(g.body));
  assert.deepEqual([g.body.profile.email, g.body.profile.phone, g.body.profile.name], ['asha@example.com', null, 'Asha']);
  const add = await c.api.put('/v1/me/phone').set(bearer(g.body.accessToken)).send({ idToken: idToken({ uid: 'g1', phone_number: '+919811144455' }) });
  assert.equal(add.status, 200, JSON.stringify(add.body));
  assert.equal(add.body.phone, '+919811144455');
  // A number that already belongs to someone else is refused.
  const taken = await c.api.put('/v1/me/phone').set(bearer(g.body.accessToken)).send({ idToken: idToken({ uid: 'g1', phone_number: '+919811122233' }) });
  assert.equal(taken.status, 409);
  // Signing in with Google again finds the same account.
  const again = await c.api.post('/v1/auth/firebase').send({ idToken: idToken({ uid: 'g1', email: 'asha@example.com', email_verified: true, firebase: { sign_in_provider: 'google.com' } }) });
  assert.equal(again.body.profile.id, g.body.profile.id);
});

test('tokens for another project, unknown keys, unverified email or staff accounts are refused', async () => {
  assert.equal((await c.api.post('/v1/auth/firebase').send({ idToken: idToken({ phone_number: '+919800000001' }, { project: 'someone-else' }) })).status, 401);
  assert.equal((await c.api.post('/v1/auth/firebase').send({ idToken: idToken({ phone_number: '+919800000001' }, { kid: 'nope' }) })).status, 401);
  assert.equal((await c.api.post('/v1/auth/firebase').send({ idToken: idToken({ email: 'x@example.com', email_verified: false, firebase: { sign_in_provider: 'google.com' } }) })).status, 400);
  await c.admin();
  const staff = await c.api.post('/v1/auth/firebase').send({ idToken: idToken({ email: 'owner@rockscart.test', email_verified: true, firebase: { sign_in_provider: 'google.com' } }) });
  assert.equal(staff.status, 403);
});

test('push goes straight to FCM; devices FCM no longer knows are switched off', async () => {
  const u = await c.customer('9811155566');
  await c.api.put('/v1/me/devices').set(bearer(u.token)).send({ token: 'live-token-'.padEnd(40, 'x'), platform: 'android' });
  const admin = await c.admin();
  const v = (await c.api.get('/v1/products/onion')).body.variants[0].id;
  const o = await c.order(u.token, [{ variantId: v, quantity: 1 }]);
  // Second phone registered by the same customer later turns out to be uninstalled.
  await c.owner.query(`INSERT INTO device_tokens(account_id, token, platform) VALUES ($1,$2,'ios')`, [u.id, 'dead-token-'.padEnd(40, 'y')]);
  await c.api.post(`/v1/admin/orders/${o.body.id}/cancel`).set(bearer(admin)).send({});
  fcm = [];
  while ((await c.worker.processBatch()) > 0);
  assert.equal(fcm.length, 1);
  assert.match(fcm[0]!.title, /cancelled/);
  const dead = (await c.owner.query(`SELECT enabled FROM device_tokens WHERE token LIKE 'dead-token-%'`)).rows[0];
  assert.equal(dead.enabled, false);
  assert.equal(c.hooks.filter((h) => h.path === '/push').length, 0, 'the webhook relay is not used when FCM is set up');
});

test('A Google account can add its mobile number with the RocksCart SMS code', async () => {
  const g = await c.api.post('/v1/auth/firebase').send({ idToken: idToken({ uid: 'g2', email: 'ravi@example.com', email_verified: true, name: 'Ravi', firebase: { sign_in_provider: 'google.com' } }) });
  const auth = bearer(g.body.accessToken);
  const sent = await c.api.post('/v1/auth/otp/request').send({ phone: '9811177788' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const wrong = await c.api.put('/v1/me/phone').set(auth).send({ phone: '9811177788', code: sent.body.devCode === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 400);
  const ok = await c.api.put('/v1/me/phone').set(auth).send({ phone: '9811177788', code: sent.body.devCode });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.phone, '+919811177788');
  // The code is used up and the number now belongs to Ravi.
  assert.equal((await c.api.put('/v1/me/phone').set(auth).send({ phone: '9811177788', code: sent.body.devCode })).status, 400);
});

test('typing someone else\'s email into a profile never lets them into that account', async () => {
  const google = () => c.api.post('/v1/auth/firebase').send({ idToken: idToken({ uid: 'v1', email: 'victim@example.com', email_verified: true, name: 'Victim', firebase: { sign_in_provider: 'google.com' } }) });
  const other = await c.customer('9811166601');
  assert.equal((await c.api.patch('/v1/me').set(bearer(other.token)).send({ name: 'Other', email: 'victim@example.com' })).status, 200);
  const g = await google();
  assert.equal(g.status, 200, JSON.stringify(g.body));
  assert.notEqual(g.body.profile.id, other.id);
  assert.equal(g.body.profile.phone, null);
  assert.equal((await c.api.get('/v1/me').set(bearer(other.token))).body.email, null);
  assert.equal((await google()).body.profile.id, g.body.profile.id, 'the real owner keeps the same account');
});

test('a Google account without a mobile number cannot remove or change its only sign-in', async () => {
  const g = await c.api.post('/v1/auth/firebase').send({ idToken: idToken({ uid: 'o1', email: 'only@example.com', email_verified: true, firebase: { sign_in_provider: 'google.com' } }) });
  const auth = bearer(g.body.accessToken);
  for (const email of [null, 'new@example.com']) {
    const r = await c.api.patch('/v1/me').set(auth).send({ email });
    assert.deepEqual([r.status, r.body.error.code], [409, 'email_is_sign_in']);
  }
  const same = await c.api.patch('/v1/me').set(auth).send({ name: 'Only Me', email: 'Only@Example.com' });
  assert.deepEqual([same.status, same.body.name, same.body.email], [200, 'Only Me', 'only@example.com']);
});
