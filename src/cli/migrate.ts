// Applies sql/*.sql once each, in name order. Run with the database OWNER login, not the API login:
//   MIGRATE_DATABASE_URL=postgres://owner:...@host/db npm run migrate
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from 'pg';

export async function migrate(databaseUrl: string, apiRole?: string, log: (m: string) => void = console.log) {
  const dir = join(__dirname, '..', '..', 'sql');
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS public.rockscart_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query<{ name: string }>(`SELECT name FROM public.rockscart_migrations`)).rows.map((r) => r.name));
    for (const name of (await readdir(dir)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort()) {
      if (done.has(name)) continue;
      try {
        // Each file is its own BEGIN…COMMIT, so a failure leaves nothing half-applied.
        await client.query(await readFile(join(dir, name), 'utf8'));
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Migration ${name} failed: ${e instanceof Error ? e.message : e}`);
      }
      await client.query(`INSERT INTO public.rockscart_migrations(name) VALUES ($1)`, [name]);
      log(`applied ${name}`);
    }
    if (apiRole) {
      if (!/^[a-z_][a-z0-9_]{0,62}$/.test(apiRole)) throw new Error('API_DB_ROLE must be a plain lowercase role name');
      // The running API gets day-to-day access only: it cannot change tables, and it cannot delete orders,
      // payments, delivery photos or the audit trail.
      await client.query(`
        GRANT USAGE ON SCHEMA rockscart TO ${apiRole};
        GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA rockscart TO ${apiRole};
        REVOKE UPDATE ON rockscart.audit_logs, rockscart.inventory_movements, rockscart.order_status_history FROM ${apiRole};
        GRANT DELETE ON rockscart.addresses, rockscart.wishlists, rockscart.device_tokens, rockscart.product_images,
                        rockscart.carts, rockscart.cart_items, rockscart.saved_payment_methods, rockscart.customer_preferences,
                        rockscart.delivery_area_requests, rockscart.email_challenges TO ${apiRole};
        -- Things the Super Admin may remove from the portal. The database still refuses to delete anything an order points to.
        GRANT DELETE ON rockscart.categories, rockscart.subcategories, rockscart.variety_groups, rockscart.product_variants,
                        rockscart.coupons, rockscart.banners, rockscart.chatbot_rules, rockscart.content_pages TO ${apiRole};
        GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA rockscart TO ${apiRole};
        GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA rockscart TO ${apiRole};`);
      log(`granted API access to role ${apiRole}`);
    }
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  const url = process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) {
    console.error('Set MIGRATE_DATABASE_URL (or DATABASE_URL) to the database owner connection string.');
    process.exit(1);
  }
  migrate(url, process.env.API_DB_ROLE).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
