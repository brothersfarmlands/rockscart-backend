import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { CONFIG, Config } from '../config';
import { Ctx, bearer, setup } from './helpers';

let c: Ctx;
let brevo: Server;
let status = 201;
const mails: { key: unknown; body: any }[] = [];

before(async () => {
  c = await setup({ OTP_RESEND_SECONDS: '0' });
  brevo = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      mails.push({ key: req.headers['api-key'], body: JSON.parse(raw) });
      res.writeHead(status, { 'content-type': 'application/json' }).end('{"messageId":"m1"}');
    });
  });
  await new Promise<void>((r) => brevo.listen(0, '127.0.0.1', r));
});
after(async () => { await c.close(); brevo.closeAllConnections(); brevo.close(); });

/** A customer straight after the phone login: no email yet. */
async function fresh(phone: string) {
  const u = await c.customer(phone);
  await c.owner.query(`UPDATE accounts SET email=NULL, email_verified=false WHERE id=$1`, [u.id]);
  const auth = bearer(u.token);
  return {
    ...u,
    code: (email: string) => c.api.post('/v1/me/email/code').set(auth).send({ email }),
    verify: (email: string, code: string) => c.api.put('/v1/me/email').set(auth).send({ email, code }),
    me: async () => (await c.api.get('/v1/me').set(auth)).body,
  };
}
const wrongFor = (code: string) => (code === '0000' ? '1111' : '0000');

test('an order needs an email verified with its code; typing one is not enough', async () => {
  const u = await fresh('9500000001');
  const items = [{ variantId: await c.variant('tomato', '500 g'), quantity: 1 }];
  assert.equal((await u.me()).emailVerified, false);
  await c.api.patch('/v1/me').set(bearer(u.token)).send({ email: 'asha@mail.test' });
  assert.deepEqual([(await u.me()).email, (await u.me()).emailVerified], ['asha@mail.test', false]);
  assert.equal((await c.order(u.token, items)).body.error.code, 'email_required');

  const sent = await u.code(' Asha@Mail.test ');
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.match(sent.body.devCode, /^\d{4}$/);
  assert.equal((await u.verify('asha@mail.test', wrongFor(sent.body.devCode))).body.error.code, 'otp_invalid');
  assert.equal((await u.verify('other@mail.test', sent.body.devCode)).body.error.code, 'otp_invalid', 'the code only fits the address it was sent to');
  const ok = await u.verify('asha@mail.test', sent.body.devCode);
  assert.deepEqual([ok.status, ok.body.email, ok.body.emailVerified], [200, 'asha@mail.test', true]);
  assert.equal((await u.verify('asha@mail.test', sent.body.devCode)).status, 400, 'a code works once');
  assert.equal((await c.order(u.token, items)).status, 201);
});

test('five wrong tries lock the code, an old code stops working, and five codes an hour is the limit', async () => {
  const u = await fresh('9500000002');
  const first = (await u.code('ravi@mail.test')).body.devCode;
  const second = (await u.code('ravi@mail.test')).body.devCode;
  if (first !== second) assert.equal((await u.verify('ravi@mail.test', first)).status, 400);
  for (let i = first === second ? 0 : 1; i < 4; i++) assert.equal((await u.verify('ravi@mail.test', wrongFor(second))).status, 400);
  assert.equal((await u.verify('ravi@mail.test', wrongFor(second))).body.error.code, 'otp_locked');
  assert.equal((await u.verify('ravi@mail.test', second)).body.error.code, 'otp_locked');
  for (let i = 0; i < 3; i++) assert.equal((await u.code('ravi@mail.test')).status, 200);
  assert.equal((await u.code('elsewhere@mail.test')).body.error.code, 'otp_limit');
  const other = await fresh('9500000003');
  assert.equal((await other.code('ravi@mail.test')).body.error.code, 'otp_limit', 'the same inbox cannot be flooded from a second account');
});

test('the proven owner gets an address someone else only typed; a proven address cannot be taken', async () => {
  const typed = await fresh('9500000004');
  await c.api.patch('/v1/me').set(bearer(typed.token)).send({ email: 'shared@mail.test' });
  const owner = await fresh('9500000005');
  assert.equal((await owner.verify('shared@mail.test', (await owner.code('shared@mail.test')).body.devCode)).status, 200);
  assert.equal((await typed.me()).email, null);
  const r = await typed.verify('shared@mail.test', (await typed.code('shared@mail.test')).body.devCode);
  assert.deepEqual([r.status, r.body.error.code], [409, 'email_taken']);
  assert.equal((await owner.me()).emailVerified, true);
});

test('with Brevo set the code goes by email only; a failed send says so', async () => {
  const config = c.app.get<Config>(CONFIG);
  config.email = { brevoApiKey: 'key-1', from: 'shop@example.com', fromName: 'RocksCart', apiBase: `http://127.0.0.1:${(brevo.address() as AddressInfo).port}` };
  const u = await fresh('9500000006');
  const sent = await u.code('meera@mail.test');
  assert.deepEqual([sent.status, sent.body.devCode], [200, undefined]);
  const { key, body } = mails[0]!;
  assert.deepEqual([key, body.to, body.sender], ['key-1', [{ email: 'meera@mail.test' }], { name: 'RocksCart', email: 'shop@example.com' }]);
  const code = /^(\d{4}) /.exec(body.subject)![1]!;
  assert.ok(body.htmlContent.includes(code) && body.textContent.includes(code));
  status = 401;
  assert.equal((await u.code('meera@mail.test')).body.error.code, 'otp_send_failed');
  assert.equal((await u.verify('meera@mail.test', code)).status, 400);
  config.email = undefined;
  config.otp.exposeDevCode = false;
  assert.equal((await u.code('meera@mail.test')).body.error.code, 'email_not_set_up');
  config.otp.exposeDevCode = true;
});
