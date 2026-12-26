// Prepares the private test copy (render.test.yaml) each time it starts:
//   1. puts the seed pictures back, because the free plan forgets uploaded files when it sleeps,
//   2. creates one packer and three riders to try, all with TEST_STAFF_PASSWORD, if they do not exist.
// Refuses to run anywhere that takes real payments.
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { hashPassword } from '../auth/auth.service';
import { loadConfig } from '../config';
import { Db } from '../db';

const STAFF = [
  { role: 'packer', email: 'packer@test.rockscart.com', name: 'Test Packer' },
  { role: 'rider', email: 'rider1@test.rockscart.com', name: 'Test Rider One' },
  { role: 'rider', email: 'rider2@test.rockscart.com', name: 'Test Rider Two' },
  { role: 'rider', email: 'rider3@test.rockscart.com', name: 'Test Rider Three' },
];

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
    console.log('Test copy ready');
  } finally {
    await db.close();
  }
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
