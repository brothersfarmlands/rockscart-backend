// Loads the app's current catalogue (products, pack sizes, pictures, banners, "more types" groups)
// into the database. Safe to run again: products that already exist are left untouched.
//   npm run seed:catalogue                 -> every product starts with zero stock
//   npm run seed:catalogue -- --demo-stock -> made-up stock for trying the app (never real quantities)
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from '../config';
import { Db, Tx } from '../db';
import { Storage, createStorage } from '../storage/storage';

interface SeedVariant { label: string; price: number; mrp: number }
interface SeedProduct {
  id: string; name: string; localName: string; category: string; image: string; variants: SeedVariant[]; keywords?: string[];
  origin: string; shelfLife: string; tags: string[]; rating: number; description: string;
}
interface Seed {
  categories: { slug: string; image: string; banner: string; tone: string }[];
  products: SeedProduct[];
  banners: { label: string; title: string; subtitle: string; cta: string; image: string; category: string; tone: string; video?: string }[];
  subcategories: { id: string; category: string; productIds: string[] }[];
  varietyGroups: { name: string; productIds: string[] }[];
}
type Unit = 'g' | 'ml' | 'piece';

const toBase = (n: number, unit: string) => Math.round(n * (unit === 'kg' || unit === 'L' ? 1000 : 1));

/** "500 g" -> 500 g, "1 L" -> 1000 ml, "6 pcs" -> 6 pieces, "1 pc (1–1.5 kg)" -> 1 piece (about 1250 g). */
export function parsePack(label: string): { unit: Unit; amount: number; grams?: number } {
  const lead = /^(\d+(?:\.\d+)?)\s*(kg|g|ml|L)\b/.exec(label);
  if (lead) return { unit: lead[2] === 'ml' || lead[2] === 'L' ? 'ml' : 'g', amount: toBase(Number(lead[1]), lead[2]!) };
  const count = /^(\d+)\s/.exec(label);
  if (!count) throw new Error(`Cannot read pack size "${label}"`);
  const range = /\((\d+(?:\.\d+)?)\s*(kg|g)?\s*(?:[–-]\s*(\d+(?:\.\d+)?))?\s*(kg|g)\)/.exec(label);
  let grams: number | undefined;
  if (range) {
    const hiUnit = range[4]!;
    const lo = toBase(Number(range[1]), range[2] ?? hiUnit);
    const hi = range[3] ? toBase(Number(range[3]), hiUnit) : lo;
    grams = Math.round((lo + hi) / 2);
  }
  return { unit: 'piece', amount: Number(count[1]), grams };
}

/** One stock pool per product: grams, millilitres or pieces, whichever all of its pack sizes can be counted in. */
export function stockPlan(variants: SeedVariant[]): { unit: Unit; usage: number[] } {
  const packs = variants.map((v) => parsePack(v.label));
  const units = new Set(packs.map((p) => p.unit));
  if (units.size === 1) return { unit: packs[0]!.unit, usage: packs.map((p) => p.amount) };
  // A product sold both by bunch/piece and by weight is counted in grams, using the weight printed on the bunch/piece.
  if (!units.has('ml') && packs.every((p) => p.unit === 'g' || p.grams)) return { unit: 'g', usage: packs.map((p) => (p.unit === 'g' ? p.amount : p.grams!)) };
  throw new Error(`Pack sizes cannot share one stock unit: ${variants.map((v) => v.label).join(', ')}`);
}

const mimeOf = (file: string) => (file.endsWith('.mp4') ? 'video/mp4' : file.endsWith('.png') ? 'image/png' : file.endsWith('.jpg') ? 'image/jpeg' : 'image/webp');

export async function seedCatalogue(db: Db, storage: Storage, opts: { demoStock: boolean; seedDir?: string; log?: (m: string) => void }) {
  const seedDir = opts.seedDir ?? join(__dirname, '..', '..', 'seed');
  const seed = JSON.parse(await readFile(join(seedDir, 'catalogue.json'), 'utf8')) as Seed;
  const subOf = new Map<string, string>();
  for (const s of seed.subcategories) for (const id of s.productIds) subOf.set(id, s.id);
  const groupOf = new Map<string, string>();
  for (const g of seed.varietyGroups) for (const id of g.productIds) groupOf.set(id, g.name);

  // Pictures go to storage first, under stable names, so running the seed twice never duplicates them.
  const media = async (tx: Tx, asset: string, purpose: 'product' | 'category' | 'banner') => {
    const rel = asset.replace(/^assets\//, '');
    const key = `seed/${rel}`;
    const found = await tx.one<{ id: string }>(`SELECT id FROM media_assets WHERE storage_key=$1`, [key]);
    if (found) return found.id;
    const body = await readFile(join(seedDir, 'media', rel));
    await storage.put('public', key, body, mimeOf(rel));
    return (await tx.one<{ id: string }>(
      `INSERT INTO media_assets(storage_key, mime_type, bytes, visibility, purpose) VALUES ($1,$2,$3,'public',$4) RETURNING id`, [key, mimeOf(rel), body.length, purpose]))!.id;
  };

  let created = 0;
  await db.tx(async (tx) => {
    for (const c of seed.categories) {
      await tx.query(`UPDATE categories SET image_id=$2, banner_id=$3, tone=$4 WHERE slug=$1`,
        [c.slug, await media(tx, c.image, 'category'), await media(tx, c.banner, 'category'), c.tone]);
    }
    for (const g of seed.varietyGroups) await tx.query(`INSERT INTO variety_groups(name) VALUES ($1) ON CONFLICT DO NOTHING`, [g.name]);
    for (const [index, p] of seed.products.entries()) {
      if (await tx.one(`SELECT 1 FROM products WHERE slug=$1`, [p.id])) continue;
      const sub = await tx.one<{ id: string; category_id: string }>(
        `SELECT s.id, s.category_id FROM subcategories s JOIN categories c ON c.id=s.category_id WHERE c.slug=$1 AND s.slug=$2`, [p.category, subOf.get(p.id)]);
      if (!sub) throw new Error(`Product ${p.id} has no sub-category in ${p.category}`);
      const plan = stockPlan(p.variants);
      const biggest = Math.max(...plan.usage);
      // Demo numbers only: enough for about 40 of the largest pack, with an alert at about 5 packs.
      const onHand = opts.demoStock ? biggest * 40 : 0;
      const limit = opts.demoStock ? biggest * 5 : 0;
      const group = groupOf.get(p.id);
      const row = (await tx.one<{ id: string }>(
        `INSERT INTO products(slug, category_id, subcategory_id, variety_group_id, name, local_name, keywords, description, origin, shelf_life, tags, rating, stock_unit, low_stock_limit, sort_order)
         VALUES ($1,$2,$3,(SELECT id FROM variety_groups WHERE name=$4),$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
        [p.id, sub.category_id, sub.id, group ?? null, p.name, p.localName, p.keywords ?? [], p.description, p.origin, p.shelfLife, p.tags, p.rating, plan.unit, limit, index]))!;
      await tx.query(`INSERT INTO inventory(product_id, on_hand) VALUES ($1,$2)`, [row.id, onHand]);
      if (onHand > 0) {
        await tx.query(`INSERT INTO inventory_movements(product_id, kind, on_hand_delta, reserved_delta, reason, idempotency_key) VALUES ($1,'restock',$2,0,'Demo opening stock',$3)`,
          [row.id, onHand, `opening:${row.id}`]);
      }
      for (const [i, v] of p.variants.entries()) {
        await tx.query(`INSERT INTO product_variants(product_id, sku, label, stock_usage, price_paise, mrp_paise, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [row.id, `${p.id}-${i + 1}`, v.label, plan.usage[i], Math.round(v.price * 100), Math.round(v.mrp * 100), i]);
      }
      await tx.query(`INSERT INTO product_images(product_id, media_id, sort_order) VALUES ($1,$2,0)`, [row.id, await media(tx, p.image, 'product')]);
      created++;
    }
    if (!(await tx.one(`SELECT 1 FROM banners LIMIT 1`))) {
      for (const [i, b] of seed.banners.entries()) {
        await tx.query(
          `INSERT INTO banners(label, title, subtitle, cta, image_id, video_id, category_id, tone, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,(SELECT id FROM categories WHERE slug=$7),$8,$9)`,
          [b.label, b.title, b.subtitle, b.cta, await media(tx, b.image, 'banner'), b.video ? await media(tx, b.video, 'banner') : null, b.category, b.tone, i]);
      }
    }
  });
  (opts.log ?? console.log)(`catalogue: ${created} new products (${seed.products.length} in the file)${opts.demoStock ? ', with DEMO stock' : ', with zero stock'}`);
  return created;
}

if (require.main === module) {
  const config = loadConfig();
  const db = new Db(config.databaseUrl);
  seedCatalogue(db, createStorage(config), { demoStock: process.argv.includes('--demo-stock') })
    .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
    .finally(() => db.close());
}
