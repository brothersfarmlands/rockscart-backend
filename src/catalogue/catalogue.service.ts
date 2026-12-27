import { Inject, Injectable } from '@nestjs/common';
import { notFound, rupees } from '../common/http';
import { CONFIG, Config } from '../config';
import { Db, Queryable } from '../db';
import type { Charge } from '../orders/pricing';
import { STORAGE, Storage } from '../storage/storage';

export interface VariantDto { id: string; label: string; pricePaise: number; mrpPaise: number; maxQuantity: number; stockUsage: number }
export interface ProductDto {
  id: string; slug: string; name: string; localName: string; category: string; subcategory: string;
  image: string | null; images: string[]; origin: string; shelfLife: string; description: string;
  tags: string[]; rating: number; inStock: boolean; variants: VariantDto[];
  /** Stock left in the smallest unit (g, ml or piece), shared by every pack size: each pack takes its `stockUsage`. */
  available: number;
  /** Name of the "More types of…" group this product belongs to, or null. */
  varietyGroup: string | null;
  keywords: string[];
}
interface ProductRow {
  id: string; slug: string; name: string; local_name: string; keywords: string[]; description: string; origin: string;
  shelf_life: string; tags: string[]; rating: number; category: string; subcategory: string; variety_group_id: string | null;
  variety_group: string | null;
  available: number; variants: { id: string; label: string; pricePaise: number; mrpPaise: number; stockUsage: number }[] | null;
  images: string[] | null;
}
/** No customer can put more than this many of one pack in a single order. */
export const MAX_QTY_PER_LINE = 50;

const PRODUCT_SQL = `
  SELECT p.id, p.slug, p.name, p.local_name, p.keywords, p.description, p.origin, p.shelf_life, p.tags, p.rating,
         c.slug AS category, s.slug AS subcategory, p.variety_group_id,
         (SELECT g.name FROM variety_groups g WHERE g.id = p.variety_group_id) AS variety_group,
         GREATEST(COALESCE(i.on_hand - i.reserved, 0), 0) AS available,
         (SELECT json_agg(json_build_object('id', v.id, 'label', v.label, 'pricePaise', v.price_paise, 'mrpPaise', v.mrp_paise,
                 'stockUsage', v.stock_usage) ORDER BY v.sort_order, v.price_paise)
            FROM product_variants v WHERE v.product_id = p.id AND v.active) AS variants,
         (SELECT json_agg(m.storage_key ORDER BY pi.sort_order)
            FROM product_images pi JOIN media_assets m ON m.id = pi.media_id WHERE pi.product_id = p.id) AS images
    FROM products p JOIN categories c ON c.id = p.category_id JOIN subcategories s ON s.id = p.subcategory_id
    LEFT JOIN inventory i ON i.product_id = p.id
   WHERE p.active AND c.active AND s.active`;

const normalise = (t: string) => t.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

/** Same bilingual ranking as the app screens: every typed word must match; exact, then starts-with, then contains. */
export function rankSearch<T extends { name: string; local_name: string; keywords: string[]; category: string }>(rows: T[], q: string): T[] {
  const term = normalise(q);
  if (!term) return [];
  const words = term.split(' ');
  const scored: { row: T; score: number }[] = [];
  for (const row of rows) {
    const fields = [row.name, row.local_name, ...row.keywords].map(normalise);
    const hay = [...fields, row.category].join(' | ');
    if (!words.every((w) => hay.includes(w))) continue;
    let score = 3;
    if (fields.some((f) => f === term)) score = 0;
    else if (fields.some((f) => f.startsWith(term) || f.includes(' ' + term))) score = 1;
    else if (fields.some((f) => f.includes(term))) score = 2;
    scored.push({ row, score });
  }
  return scored.sort((a, b) => a.score - b.score).map((s) => s.row);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class CatalogueService {
  constructor(private readonly db: Db, @Inject(STORAGE) private readonly storage: Storage, @Inject(CONFIG) private readonly config: Config) {}

  url = (key: string | null | undefined) => (key ? this.storage.publicUrl(key) : null);

  private dto(r: ProductRow): ProductDto {
    const variants = (r.variants ?? []).map((v) => ({
      id: v.id, label: v.label, pricePaise: v.pricePaise, mrpPaise: v.mrpPaise,
      maxQuantity: Math.min(MAX_QTY_PER_LINE, Math.floor(r.available / v.stockUsage)), stockUsage: v.stockUsage,
    }));
    // The most one order could take, so the shop's real stock figure stays private when it is higher.
    const most = variants.reduce((sum, v) => sum + v.stockUsage * MAX_QTY_PER_LINE, 0);
    const images = (r.images ?? []).map((k) => this.storage.publicUrl(k));
    return {
      id: r.id, slug: r.slug, name: r.name, localName: r.local_name, category: r.category, subcategory: r.subcategory,
      image: images[0] ?? null, images, origin: r.origin, shelfLife: r.shelf_life, description: r.description,
      tags: r.tags, rating: r.rating, inStock: variants.some((v) => v.maxQuantity > 0), variants,
      available: Math.min(r.available, most),
      varietyGroup: r.variety_group, keywords: r.keywords,
    };
  }

  async products(f: { category?: string; sub?: string; tag?: string; ids?: string[]; q?: string; limit: number; offset: number }) {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (f.category) add('c.slug = ?', f.category);
    if (f.sub) add('s.slug = ?', f.sub);
    if (f.tag) add('? = ANY(p.tags)', f.tag);
    if (f.ids) {
      params.push(f.ids);
      where.push(`(p.id::text = ANY($${params.length}::text[]) OR p.slug = ANY($${params.length}::text[]))`);
    }
    const sql = `${PRODUCT_SQL}${where.map((w) => ` AND ${w}`).join('')} ORDER BY c.sort_order, p.sort_order, p.name`;
    let rows = (await this.db.query<ProductRow>(sql, params)).rows;
    if (f.q !== undefined) rows = rankSearch(rows, f.q);
    return { total: rows.length, items: rows.slice(f.offset, f.offset + f.limit).map((r) => this.dto(r)) };
  }

  async search(q: string, limit = 20): Promise<ProductDto[]> {
    return (await this.products({ q, limit, offset: 0 })).items;
  }

  async product(idOrSlug: string) {
    const r = await this.db.one<ProductRow>(`${PRODUCT_SQL} AND ${UUID.test(idOrSlug) ? 'p.id = $1::uuid' : 'p.slug = $1'}`, [idOrSlug]);
    if (!r) throw notFound('This product is not available.');
    let varieties: { name: string; products: ProductDto[] } = { name: '', products: [] };
    if (r.variety_group_id) {
      const g = await this.db.one<{ name: string }>(`SELECT name FROM variety_groups WHERE id=$1`, [r.variety_group_id]);
      const others = (await this.db.query<ProductRow>(`${PRODUCT_SQL} AND p.variety_group_id = $1 AND p.id <> $2 ORDER BY p.sort_order, p.name`, [r.variety_group_id, r.id])).rows;
      varieties = { name: g?.name ?? '', products: others.map((o) => this.dto(o)) };
    }
    // "You may also like": same sub-category, never repeating the other types already shown above.
    const skip = [r.id, ...varieties.products.map((p) => p.id)];
    const related = (await this.db.query<ProductRow>(
      `${PRODUCT_SQL} AND s.slug = $1 AND c.slug = $2 AND p.id <> ALL($3::uuid[]) ORDER BY p.sort_order, p.name LIMIT 8`, [r.subcategory, r.category, skip])).rows;
    return { ...this.dto(r), varieties, related: related.map((o) => this.dto(o)) };
  }

  async categories() {
    const rows = (await this.db.query(
      `SELECT c.slug, c.name, c.tagline, c.tone, im.storage_key AS image, bn.storage_key AS banner,
              COALESCE((SELECT json_agg(json_build_object('slug', s.slug, 'name', s.name, 'productCount',
                         (SELECT count(*) FROM products p WHERE p.subcategory_id = s.id AND p.active)) ORDER BY s.sort_order)
                 FROM subcategories s WHERE s.category_id = c.id AND s.active), '[]') AS subcategories
         FROM categories c LEFT JOIN media_assets im ON im.id = c.image_id LEFT JOIN media_assets bn ON bn.id = c.banner_id
        WHERE c.active ORDER BY c.sort_order`)).rows;
    return rows.map((c) => ({ ...c, image: this.url(c.image), banner: this.url(c.banner) }));
  }

  async banners(placement: 'home' | 'deals') {
    const rows = (await this.db.query(
      `SELECT b.id, b.label, b.title, b.subtitle, b.cta, b.tone, c.slug AS category, im.storage_key AS image, vd.storage_key AS video
         FROM banners b JOIN media_assets im ON im.id = b.image_id LEFT JOIN media_assets vd ON vd.id = b.video_id
         LEFT JOIN categories c ON c.id = b.category_id
        WHERE b.active AND b.placement IN ($1, 'both')
          AND (b.starts_at IS NULL OR b.starts_at <= now()) AND (b.ends_at IS NULL OR b.ends_at > now())
        ORDER BY b.sort_order`, [placement])).rows;
    return rows.map((b) => ({ ...b, image: this.url(b.image), video: this.url(b.video) }));
  }

  async coupons() {
    return (await this.db.query(
      `SELECT code, title, description, kind, value, min_order_paise AS "minOrderPaise", max_discount_paise AS "maxDiscountPaise",
              first_order_only AS "firstOrderOnly"
         FROM coupons WHERE active AND (starts_at IS NULL OR starts_at <= now()) AND (ends_at IS NULL OR ends_at > now())
        ORDER BY min_order_paise`)).rows;
  }

  /** Pass the open transaction when there is one, so a checkout never waits for a second database connection. */
  async policy(q: Queryable = this.db) {
    const p = (await q.query<{ id: string; delivery_fee_paise: number; free_delivery_min_paise: number; add_items_window_minutes: number; handling_fee_paise: number; extra_charges: Charge[] }>(
      `SELECT id, delivery_fee_paise, free_delivery_min_paise, add_items_window_minutes, handling_fee_paise, extra_charges
         FROM pricing_policies WHERE effective_from <= now() ORDER BY effective_from DESC LIMIT 1`)).rows[0];
    if (!p) throw new Error('No pricing policy is in effect; run the reference seed.');
    return p;
  }

  /** Every order is prepaid: with online payments switched off, nothing can be ordered. */
  paymentMethods(): ('upi' | 'card')[] {
    return this.config.onlinePayments === 'disabled' ? [] : ['upi', 'card'];
  }

  async setting<T>(key: string, fallback: T): Promise<T> {
    const r = await this.db.one<{ value: T }>(`SELECT value FROM app_settings WHERE key=$1`, [key]);
    return r?.value ?? fallback;
  }

  async appConfig() {
    const p = await this.policy();
    return {
      currency: 'INR',
      deliveryFeePaise: p.delivery_fee_paise,
      freeDeliveryMinPaise: p.free_delivery_min_paise,
      handlingFeePaise: p.handling_fee_paise,
      extraCharges: p.extra_charges,
      addItemsWindowMinutes: p.add_items_window_minutes,
      deliveryTerms: await this.setting<string>('delivery_terms', ''),
      maxQuantityPerItem: MAX_QTY_PER_LINE,
      paymentMethods: this.paymentMethods(),
      popularSearches: await this.setting<string[]>('popular_searches', []),
      support: await this.setting<Record<string, unknown>>('support', {}),
    };
  }

  /** Where we deliver: the sectors and societies a customer can choose from. */
  async deliveryAreas() {
    return (await this.db.query(
      `SELECT s.id, s.name, json_agg(json_build_object('id', y.id, 'name', y.name) ORDER BY lower(y.name)) AS societies
         FROM delivery_sectors s JOIN delivery_societies y ON y.sector_id = s.id AND y.active
        WHERE s.active GROUP BY s.id ORDER BY s.sort_order, s.name`)).rows;
  }

  async page(slug: string) {
    const r = await this.db.one(`SELECT slug, title, body, updated_at AS "updatedAt" FROM content_pages WHERE slug=$1 AND published`, [slug]);
    if (!r) throw notFound();
    return r;
  }

  /** Ready-made chat answers managed in the chatbot_rules table; no AI service involved. */
  async chat(message: string, customerId: string | undefined) {
    const text = message.toLowerCase().replace(/[^a-z0-9₹\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const reply = (t: string, links: { label: string; screen: string; orderId?: string }[] = [], products: ProductDto[] = []) => ({ text: t, links, products });
    if (!text) return reply("Please type your question and I'll help right away.");
    const rules = (await this.db.query<{ topic: string; match_terms: string[]; reply_template: string; action_key: string | null; priority: number }>(
      `SELECT topic, match_terms, reply_template, action_key, priority FROM chatbot_rules WHERE active ORDER BY priority DESC`)).rows;
    const has = (words: string[]) => words.some((w) => new RegExp(`\\b${w.replace(/[^a-z0-9 ]/g, '')}`).test(text));
    const labels: Record<string, string> = {
      help: 'Help & Support', orders: 'My Orders', deals: 'My Deals', payments: 'Payment Settings',
      addresses: 'Saved Addresses', notifications: 'Notification Preferences',
    };
    const fill = async (template: string) => {
      const p = await this.policy();
      const support = await this.setting<{ hours?: string }>('support', {});
      const coupons = (await this.coupons()).map((c) => `• ${c.code} – ${c.title} (${String(c.description).toLowerCase()})`).join('\n');
      return template.replace(/\\n/g, '\n')
        .replaceAll('{delivery_fee}', rupees(p.delivery_fee_paise)).replaceAll('{free_delivery_min}', rupees(p.free_delivery_min_paise))
        .replaceAll('{add_items_minutes}', String(p.add_items_window_minutes)).replaceAll('{coupons}', coupons)
        .replaceAll('{support_hours}', support.hours ?? 'during working hours');
    };
    const answer = async (rule: (typeof rules)[number]) => {
      if (rule.action_key === 'order_status') {
        const o = customerId ? await this.db.one<{ id: string; order_number: number; status: string; total_paise: number }>(
          `SELECT id, order_number, status, total_paise FROM orders WHERE customer_id=$1
            ORDER BY (status IN ('placed','packed','out_for_delivery')) DESC, placed_at DESC LIMIT 1`, [customerId]) : undefined;
        if (!o) return reply(await fill(rule.reply_template), [{ label: 'Start shopping', screen: 'categories' }]);
        const label = ({ placed: 'Order placed', packed: 'Packed', out_for_delivery: 'Out for delivery', delivered: 'Delivered', cancelled: 'Cancelled' } as Record<string, string>)[o.status];
        const active = ['placed', 'packed', 'out_for_delivery'].includes(o.status);
        return reply(`Your ${active ? '' : 'latest '}order #${o.order_number} (${rupees(o.total_paise)}) is: ${label}.`,
          [...(active ? [{ label: 'Track order', screen: 'track', orderId: o.id }] : []), { label: 'My Orders', screen: 'orders' }]);
      }
      const link = rule.action_key && labels[rule.action_key] ? [{ label: labels[rule.action_key]!, screen: rule.action_key }] : [];
      return reply(await fill(rule.reply_template), link);
    };
    for (const rule of rules.filter((r) => r.priority >= 0)) if (has(rule.match_terms)) return answer(rule);
    const filler = new Set(['the', 'and', 'for', 'you', 'have', 'has', 'got', 'any', 'sell', 'selling', 'price', 'prices', 'rate', 'cost', 'much',
      'how', 'what', 'whats', 'is', 'are', 'of', 'do', 'does', 'can', 'get', 'buy', 'want', 'need', 'some', 'available',
      'stock', 'show', 'find', 'me', 'please', 'fresh', 'today', 'with', 'your', 'there', 'kya', 'hai', 'chahiye']);
    const words = text.split(' ').filter((w) => w.length > 2 && !filler.has(w));
    let found: ProductDto[] = words.length ? await this.search(words.join(' '), 3) : [];
    for (const w of words) {
      if (found.length) break;
      found = await this.search(w, 3);
    }
    if (found.length) {
      const lines = found.map((p) => {
        const v = p.variants[0];
        return v ? `• ${p.name} – ${rupees(v.pricePaise)} for ${v.label}${p.inStock ? '' : ' (out of stock)'}` : `• ${p.name}`;
      }).join('\n');
      return reply(`Here's what I found:\n${lines}`, [], found);
    }
    for (const rule of rules.filter((r) => r.priority < 0)) if (has(rule.match_terms)) return answer(rule);
    return reply("Sorry, I didn't get that. I can help with orders, delivery, offers, refunds, payments and products – or connect you to our support team.",
      [{ label: 'Help & Support', screen: 'help' }]);
  }
}
