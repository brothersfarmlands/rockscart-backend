// Creates (or resets the password of) a Super Admin. Run on the server only; there is no API for this.
//   ADMIN_PASSWORD='a long password' npm run create-admin -- --email owner@example.com --name "Owner"
import { hashPassword } from '../auth/auth.service';
import { Db } from '../db';

export async function createAdmin(db: Db, email: string, name: string, password: string) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Enter a valid email');
  if (password.length < 10) throw new Error('The password must be at least 10 characters');
  const hash = await hashPassword(password);
  return db.tx(async (tx) => {
    const acc = (await tx.one<{ id: string }>(
      `INSERT INTO accounts(email, display_name, password_hash) VALUES ($1,$2,$3)
       ON CONFLICT (email) DO UPDATE SET password_hash=EXCLUDED.password_hash, display_name=EXCLUDED.display_name,
         active=true, failed_logins=0, locked_until=NULL, updated_at=now() RETURNING id`, [email.toLowerCase(), name, hash]))!;
    await tx.query(`INSERT INTO account_roles(account_id, role_code) VALUES ($1,'super_admin') ON CONFLICT DO NOTHING`, [acc.id]);
    await tx.query(`UPDATE auth_sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL`, [acc.id]);
    return acc.id;
  });
}

if (require.main === module) {
  const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : undefined; };
  const email = arg('email');
  const password = process.env.ADMIN_PASSWORD;
  const url = process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!email || !password || !url) {
    console.error(`Usage: ADMIN_PASSWORD='...' npm run create-admin -- --email you@example.com --name "Your Name"  (DATABASE_URL must be set)`);
    process.exit(1);
  }
  const db = new Db(url);
  createAdmin(db, email, arg('name') ?? 'Super Admin', password)
    .then(() => console.log(`Super Admin ready: ${email.toLowerCase()}`))
    .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
    .finally(() => db.close());
}
