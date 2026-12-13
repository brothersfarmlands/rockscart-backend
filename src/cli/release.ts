// Runs before the API starts on hosts without a shell or release step (Render free plan):
//   1. applies new sql/ migrations with the owner login and grants the API login its access,
//   2. loads the app catalogue once, into an empty database,
//   3. creates the first Super Admin from BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD if none exists yet.
// Every step is safe to repeat on each start.
import { argon2Verify } from 'hash-wasm';
import { Client } from 'pg';
import { loadConfig } from '../config';
import { Db } from '../db';
import { createStorage } from '../storage/storage';
import { createAdmin } from './create-admin';
import { migrate } from './migrate';
import { seedCatalogue } from './seed-catalogue';

// Names the setting at fault without printing it, since connection strings hold passwords.
function checkUrl(name: string) {
  const v = process.env[name];
  if (!v) return;
  try { new URL(v); } catch {
    throw new Error(`${name} is not a valid URL. Remove any [ ] around the password, and if the password has symbols such as @ # / ? % : reset it to letters and digits only.`);
  }
}

async function main() {
  for (const n of ['DATABASE_URL', 'MIGRATE_DATABASE_URL', 'S3_ENDPOINT', 'PUBLIC_MEDIA_BASE_URL']) checkUrl(n);
  const config = loadConfig();
  const ownerUrl = process.env.MIGRATE_DATABASE_URL ?? config.databaseUrl;
  await migrate(ownerUrl, process.env.API_DB_ROLE);
  if (process.env.DB_STARTUP_OPTIONS === 'off') {
    // No startup options through this pooler: keep the schema search path on both logins instead.
    const c = new Client({ connectionString: ownerUrl });
    await c.connect();
    try {
      const api = process.env.API_DB_ROLE;
      for (const role of ['CURRENT_USER', ...(api && /^[a-z_][a-z0-9_]{0,62}$/.test(api) ? [api] : [])]) {
        // Needs CREATEROLE for other logins; if refused, set it once by hand: ALTER ROLE <login> SET search_path = rockscart, public;
        await c.query(`ALTER ROLE ${role} SET search_path = rockscart, public`).catch((e) => console.warn(`search_path for ${role}: ${e.message}`));
      }
    } finally {
      await c.end();
    }
  }
  const db = new Db(ownerUrl);
  try {
    const products = (await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM products`))!.n;
    if (products === 0) {
      console.log('empty catalogue: loading the app products');
      await seedCatalogue(db, createStorage(config), { demoStock: process.env.SEED_DEMO_STOCK === 'true' });
    }
    // BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD are the source of truth for that one Super Admin:
    // created when missing, and its password reset whenever the setting changes. Never stops the API from starting.
    const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase(); const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
    if (email && password) {
      const acc = await db.one<{ password_hash: string | null; admin: boolean }>(
        `SELECT a.password_hash, EXISTS (SELECT 1 FROM account_roles r WHERE r.account_id=a.id AND r.role_code='super_admin') AS admin
           FROM accounts a WHERE a.email=$1`, [email]);
      const same = !!acc?.admin && !!acc.password_hash && (await argon2Verify({ password, hash: acc.password_hash }).catch(() => false));
      if (!same) {
        try {
          await createAdmin(db, email, 'Super Admin', password);
          console.log(acc?.admin ? `Super Admin password updated from BOOTSTRAP_ADMIN_PASSWORD: ${email}` : `Super Admin ready: ${email}`);
        } catch (e) {
          console.warn(`BOOTSTRAP_ADMIN_PASSWORD not applied: ${e instanceof Error ? e.message : e}`);
        }
      }
    }
  } finally {
    await db.close();
  }
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
