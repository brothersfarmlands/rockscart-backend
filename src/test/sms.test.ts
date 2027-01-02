import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { loadConfig } from '../config';
import { sendOtpSms } from '../notify/sms';

let server: Server;
let base = '';
const seen: { method: string; url: string; authkey?: string }[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };

before(async () => {
  server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', authkey: req.headers.authkey as string | undefined });
    req.resume();
    req.on('end', () => { res.writeHead(reply.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply.body)); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const env = { NODE_ENV: 'production', DATABASE_URL: 'postgres://x', JWT_SECRET: 'j'.repeat(40), OTP_SECRET: 'o'.repeat(40), BREVO_API_KEY: 'k', EMAIL_FROM: 'shop@example.com' };

test('production starts with 2Factor or MSG91 keys instead of an SMS relay', () => {
  assert.ok(loadConfig({ ...env, TWOFACTOR_API_KEY: 'k' }).sms.twoFactor);
  assert.ok(loadConfig({ ...env, MSG91_AUTH_KEY: 'a', MSG91_TEMPLATE_ID: 't' }).sms.msg91);
  assert.throws(() => loadConfig({ ...env, MSG91_AUTH_KEY: 'a' }), /SMS provider/);
});

test('2Factor gets the number, our code and the template in the URL', async () => {
  seen.length = 0;
  reply = { status: 200, body: { Status: 'Success', Details: 'session-1' } };
  const sms = loadConfig({ ...env, TWOFACTOR_API_KEY: 'key-1', TWOFACTOR_TEMPLATE: 'RocksCart OTP', TWOFACTOR_API_BASE: base }).sms;
  assert.deepEqual(await sendOtpSms(sms, '+919876543210', '4821', 5), { ok: true, id: 'session-1' });
  assert.equal(seen[0]!.method, 'GET');
  assert.equal(seen[0]!.url, '/API/V1/key-1/SMS/%2B919876543210/4821/RocksCart%20OTP');
  reply = { status: 200, body: { Status: 'Error', Details: 'Invalid API Key' } };
  assert.equal((await sendOtpSms(sms, '+919876543210', '4821', 5))?.ok, false);
});

test('MSG91 gets the template, number without + and our code, with the auth key header', async () => {
  seen.length = 0;
  reply = { status: 200, body: { type: 'success', request_id: 'req-1' } };
  const sms = loadConfig({ ...env, MSG91_AUTH_KEY: 'auth-1', MSG91_TEMPLATE_ID: 'tpl-1', MSG91_API_BASE: base }).sms;
  assert.deepEqual(await sendOtpSms(sms, '+919876543210', '4821', 5), { ok: true, id: 'req-1' });
  assert.equal(seen[0]!.method, 'POST');
  assert.equal(seen[0]!.url, '/api/v5/otp?template_id=tpl-1&mobile=919876543210&otp=4821');
  assert.equal(seen[0]!.authkey, 'auth-1');
  reply = { status: 401, body: { type: 'error', message: 'bad key' } };
  assert.equal((await sendOtpSms(sms, '+919876543210', '4821', 5))?.ok, false);
});
