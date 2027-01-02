// Test harness: every test file gets its own empty PostgreSQL database, migrated and seeded exactly like a real install,
// and the API connects with the restricted API login (not the owner), so missing permissions fail the tests.
import { INestApplication } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Pool } from 'pg';
import request from 'supertest';
import { closeApp, createApp } from '../app';
import { createAdmin } from '../cli/create-admin';
import { migrate } from '../cli/migrate';
import { seedCatalogue } from '../cli/seed-catalogue';
import { Db } from '../db';
import { OutboxWorker } from '../notify/notify';
import { STORAGE, Storage } from '../storage/storage';

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

export interface Ctx {
  app: INestApplication;
  api: ReturnType<typeof request>;
  owner: Pool;
  worker: OutboxWorker;
  storageDir: string;
  hooks: { path: string; body: any }[];
  close(): Promise<void>;
  customer(phone: string, whatsappOptIn?: boolean): Promise<{ token: string; refreshToken: string; id: string }>;
  admin(): Promise<string>;
  variant(slug: string, label: string): Promise<string>;
  /** Signs a packer or rider in; returns the account id and token. */
  staff(role: 'packer' | 'rider', name: string): Promise<{ id: string; token: string }>;
  society(name?: string): Promise<string>;
  address(token: string): Promise<string>;
  order(token: string, items: { variantId: string; quantity: number }[], extra?: Record<string, unknown>): Promise<request.Response>;
}

export async function setup(env: Record<string, string> = {}): Promise<Ctx> {
  const name = `rc_test_${randomBytes(5).toString('hex')}`;
  const adminClient = new Client({ connectionString: ADMIN_URL });
  await adminClient.connect();
  await adminClient.query(`DO $$ BEGIN CREATE ROLE rc_api LOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  await adminClient.query(`CREATE DATABASE ${name}`);
  await adminClient.end();
  const ownerUrl = ADMIN_URL.replace(/\/[^/]+$/, `/${name}`);
  const apiUrl = ownerUrl.replace(/\/\/[^@]+@/, '//rc_api@');
  await migrate(ownerUrl, 'rc_api', () => undefined);

  const hooks: Ctx['hooks'] = [];
  const hookServer: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      hooks.push({ path: req.url ?? '', body: JSON.parse(raw || '{}') });
      res.writeHead(req.url?.includes('fail') ? 500 : 200, { 'content-type': 'application/json' }).end('{"id":"msg-1"}');
    });
  });
  await new Promise<void>((r) => hookServer.listen(0, '127.0.0.1', r));
  const hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}`;
  const storageDir = await mkdtemp(join(tmpdir(), 'rc-storage-'));

  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: apiUrl, JWT_SECRET: 'j'.repeat(40), OTP_SECRET: 'o'.repeat(40), OTP_EXPOSE_DEV_CODE: 'true',
    STORAGE_DIR: storageDir, PUBLIC_MEDIA_BASE_URL: 'http://media.test/media', ONLINE_PAYMENTS: 'demo',
    WHATSAPP_WEBHOOK_URL: `${hookUrl}/whatsapp`, PUSH_WEBHOOK_URL: `${hookUrl}/push`, ...env,
  });
  const app = await createApp();
  await app.init();
  await seedCatalogue(app.get(Db), app.get<Storage>(STORAGE), { demoStock: true, log: () => undefined });
  const owner = new Pool({ connectionString: ownerUrl, options: '-c search_path=rockscart,public', max: 2 });
  const api = request(app.getHttpServer());
  let adminToken: string | undefined;

  const ctx: Ctx = {
    app, api, owner, hooks, storageDir, worker: app.get(OutboxWorker),
    async close() {
      await closeApp(app);
      await owner.end();
      await new Promise((r) => hookServer.close(r));
      await rm(storageDir, { recursive: true, force: true });
      const c = new Client({ connectionString: ADMIN_URL });
      await c.connect();
      await c.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await c.end();
    },
    async customer(phone, whatsappOptIn) {
      const r = await api.post('/v1/auth/otp/request').send({ phone });
      if (r.status !== 200) throw new Error(`otp request failed: ${r.status} ${JSON.stringify(r.body)}`);
      const v = await api.post('/v1/auth/otp/verify').send({ phone, code: r.body.devCode, ...(whatsappOptIn === undefined ? {} : { whatsappOptIn }) });
      if (v.status !== 200) throw new Error(`otp verify failed: ${v.status} ${JSON.stringify(v.body)}`);
      // Ordering needs a verified email; tests about that rule clear it again.
      if (!v.body.profile.email) {
        await api.patch('/v1/me').set('authorization', `Bearer ${v.body.accessToken}`).send({ email: `${phone.replace(/\D/g, '')}@customer.test` });
        await owner.query(`UPDATE accounts SET email_verified=true WHERE id=$1`, [v.body.profile.id]);
      }
      return { token: v.body.accessToken, refreshToken: v.body.refreshToken, id: v.body.profile.id };
    },
    async admin() {
      if (!adminToken) {
        const db = new Db(ownerUrl);
        await createAdmin(db, 'owner@rockscart.test', 'Owner', 'correct-horse-battery');
        await db.close();
        const r = await api.post('/v1/auth/staff/login').send({ email: 'owner@rockscart.test', password: 'correct-horse-battery' });
        adminToken = r.body.accessToken as string;
      }
      return adminToken;
    },
    async variant(slug, label) {
      const r = await api.get(`/v1/products/${slug}`);
      const v = r.body.variants.find((x: { label: string }) => x.label === label);
      if (!v) throw new Error(`no variant ${slug} ${label}`);
      return v.id;
    },
    async staff(role, name) {
      const email = `${name.toLowerCase()}@rockscart.test`; const password = `${role}-password-1`;
      const r = await api.post(`/v1/admin/${role}s`).set('authorization', `Bearer ${await ctx.admin()}`).send({ name, email, password });
      if (r.status !== 201) throw new Error(`staff failed: ${JSON.stringify(r.body)}`);
      const login = await api.post('/v1/auth/staff/login').send({ email, password, portal: role });
      return { id: r.body.id, token: login.body.accessToken };
    },
    async society(name = 'RPS Savana') {
      const r = await api.get('/v1/delivery-areas');
      return r.body.flatMap((s: any) => s.societies).find((y: any) => y.name === name).id;
    },
    async address(token) {
      const r = await api.post('/v1/me/addresses').set('authorization', `Bearer ${token}`).send({
        label: 'Home', recipientName: 'Asha Verma', phone: '9812345678', house: 'Flat 12', societyId: await ctx.society(),
      });
      if (r.status !== 201) throw new Error(`address failed: ${JSON.stringify(r.body)}`);
      return r.body.id;
    },
    async order(token, items, extra = {}) {
      const addresses = await api.get('/v1/me/addresses').set('authorization', `Bearer ${token}`);
      const addressId = addresses.body[0]?.id ?? (await ctx.address(token));
      return api.post('/v1/orders').set('authorization', `Bearer ${token}`).set('idempotency-key', randomBytes(8).toString('hex'))
        .send({ items, addressId, paymentMethod: 'upi', ...extra });
    },
  };
  return ctx;
}
export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
