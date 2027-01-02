// Copies every stored file from the S3-compatible storage in S3_* (for example Supabase) to this server's STORAGE_DIR.
// Used once when moving hosts. Reads the list from media_assets, only reads from the old storage, and is safe to repeat:
// files that are already here with the recorded size are skipped.
//   DATABASE_URL=... STORAGE_DIR=/opt/rockscart/storage S3_ENDPOINT=... S3_BUCKET_PUBLIC=... node dist/cli/copy-media.js
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { Db } from '../db';
import { LocalStorage, S3Storage, Storage, Visibility } from '../storage/storage';

export async function copyMedia(db: Db, from: Pick<Storage, 'read'>, dir: string, log: (m: string) => void = console.log) {
  const to = new LocalStorage(dir, '');
  const { rows } = await db.query<{ storage_key: string; mime_type: string; bytes: number; visibility: Visibility }>(
    `SELECT storage_key, mime_type, bytes, visibility FROM rockscart.media_assets ORDER BY created_at, id`);
  let copied = 0; let skipped = 0; const failed: string[] = [];
  for (const m of rows) {
    const size = await stat(join(dir, m.visibility, m.storage_key)).then((s) => s.size, () => -1);
    if (size === m.bytes) { skipped++; continue; }
    try {
      const body = await buffer(await from.read(m.visibility, m.storage_key));
      if (body.length !== m.bytes) throw new Error(`expected ${m.bytes} bytes, got ${body.length}`);
      await to.put(m.visibility, m.storage_key, body);
      copied++;
    } catch (e) {
      failed.push(m.storage_key);
      log(`FAILED ${m.visibility}/${m.storage_key}: ${e instanceof Error ? e.message : e}`);
    }
  }
  log(`files: ${rows.length} listed, ${copied} copied, ${skipped} already here, ${failed.length} failed`);
  return { total: rows.length, copied, skipped, failed };
}

async function main() {
  const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`Set ${k}`); return v; };
  const from = new S3Storage({
    endpoint: need('S3_ENDPOINT'), region: process.env.S3_REGION ?? 'auto',
    bucketPublic: need('S3_BUCKET_PUBLIC'), bucketPrivate: need('S3_BUCKET_PRIVATE'),
    accessKeyId: need('S3_ACCESS_KEY_ID'), secretAccessKey: need('S3_SECRET_ACCESS_KEY'),
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
  }, '');
  const db = new Db(need('DATABASE_URL'));
  try {
    if ((await copyMedia(db, from, need('STORAGE_DIR'))).failed.length) process.exitCode = 1;
  } finally {
    await db.close();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
