// Prepares the private test copy (render.test.yaml) each time it starts:
//   1. puts the seed pictures back, because the free plan forgets uploaded files when it sleeps,
//   2. creates one packer and three riders to try, all with TEST_STAFF_PASSWORD, if they do not exist,
//   3. tops the shop up to six new sample orders, placed through the normal API by made-up customers.
// Refuses to run anywhere that takes real payments.
import { randomUUID } from 'node:crypto';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { AddressInfo } from 'node:net';
import { closeApp, createApp } from '../app';
import { hashPassword } from '../auth/auth.service';
import { loadConfig } from '../config';
import { Db } from '../db';

const STAFF = [
  { role: 'packer', email: 'packer@test.rockscart.com', name: 'Test Packer' },
  { role: 'rider', email: 'rider1@test.rockscart.com', name: 'Test Rider One' },
  { role: 'rider', email: 'rider2@test.rockscart.com', name: 'Test Rider Two' },
  { role: 'rider', email: 'rider3@test.rockscart.com', name: 'Test Rider Three' },
];

const CUSTOMERS = [
  { name: 'Asha Verma', phone: '9000000101' },
  { name: 'Rohit Mehta', phone: '9000000102' },
  { name: 'Neha Gupta', phone: '9000000103' },
];

async function sampleOrders(db: Db, count: number) {
  const app = await createApp();
  try {
    await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/v1`;
    const call = async (path: string, body?: unknown, token?: string, method = body ? 'POST' : 'GET') => {
      const r = await fetch(base + path, {
        method,
        headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = (await r.json()) as any;
      if (!r.ok) throw new Error(`${path}: ${json?.error?.message ?? r.status}`);
      return json;
    };
    const products = (await call('/products?limit=60')).items as { variants: { id: string }[] }[];
    const sectors = (await call('/delivery-areas')) as { societies: { id: string }[] }[];
    for (let i = 0; i < CUSTOMERS.length; i++) {
      const c = CUSTOMERS[i]!;
      const { devCode } = await call('/auth/otp/request', { phone: c.phone });
      const { accessToken, profile } = await call('/auth/otp/verify', { phone: c.phone, code: devCode });
      await call('/me', { name: c.name }, accessToken, 'PATCH');
      // Made-up customers cannot read an email, so theirs counts as verified.
      await db.query(`UPDATE accounts SET email=$2, email_verified=true WHERE id=$1`, [profile.id, `customer${i + 1}@test.rockscart.com`]);
      const saved = (await call('/me/addresses', undefined, accessToken)) as { id: string }[];
      const address = saved[0] ?? (await call('/me/addresses', {
        label: 'Home', recipientName: c.name, phone: c.phone, house: `Tower ${'ABC'[i]}, 10${i + 1}`,
        societyId: sectors[(i * 4) % sectors.length]!.societies[0]!.id,
      }, accessToken));
      for (let n = i; n < count; n += CUSTOMERS.length) {
        const items = [0, 1, 2].map((k) => ({ variantId: products[(n * 3 + k) % products.length]!.variants[0]!.id, quantity: k + 1 }));
        await call('/orders', { items, addressId: address.id, paymentMethod: 'upi' }, accessToken);
      }
    }
  } finally {
    await closeApp(app);
  }
}

async function main() {
  const config = loadConfig();
  if (config.env !== 'development' || config.onlinePayments !== 'demo') throw new Error('The test copy needs NODE_ENV=development and ONLINE_PAYMENTS=demo');
  const password = process.env.TEST_STAFF_PASSWORD;
  if (!password || password.length < 10) throw new Error('TEST_STAFF_PASSWORD must be at least 10 characters');
  if (config.storage.driver === 'local') {
    await cp(join(__dirname, '..', '..', 'seed', 'media'), join(config.storage.dir, 'public', 'seed'), { recursive: true });
  }
  const db = new Db(process.env.MIGRATE_DATABASE_URL ?? config.databaseUrl);
  try {
    const hash = await hashPassword(password);
    await db.tx(async (tx) => {
      for (const s of STAFF) {
        const made = await tx.one<{ id: string }>(
          `INSERT INTO accounts(email, display_name, password_hash) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING RETURNING id`, [s.email, s.name, hash]);
        if (made) await tx.query(`INSERT INTO account_roles(account_id, role_code) VALUES ($1,$2)`, [made.id, s.role]);
      }
    });
    const waiting = (await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE status='placed'`))!.n;
    if (waiting < 6) await sampleOrders(db, 6 - waiting);
    console.log('Test copy ready');
  } finally {
    await db.close();
  }
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
