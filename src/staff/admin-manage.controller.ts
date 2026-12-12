import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { CatalogueService } from '../catalogue/catalogue.service';
import { Actor, CurrentActor, Roles, badRequest, conflict, idParam, notFound, parse, uuid } from '../common/http';
import { CONFIG, Config } from '../config';
import { Db, Queryable, isUniqueViolation } from '../db';
import { setClause, writeAudit } from './admin.controller';

const text = (max: number) => z.string().trim().min(1).max(max);
const slug = z.string().regex(/^[a-z0-9-]{1,60}$/);
const page = { limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) };
const sortOrder = z.number().int().min(-1000).max(100_000);
const tone = z.enum(['brand', 'sun', 'leaf']);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'Use a real date.');
const isForeignKey = (e: unknown) => (e as { code?: string })?.code === '23503';

const categoryBody = z.strictObject({
  slug, name: text(60), tagline: z.string().trim().max(120).default(''), tone: tone.default('brand'),
  imageId: uuid.nullable().optional(), bannerId: uuid.nullable().optional(), sortOrder: sortOrder.default(0), active: z.boolean().default(true),
});
const categoryPatch = categoryBody.omit({ slug: true }).partial();
const subcategoryBody = z.strictObject({ slug, name: text(60), sortOrder: sortOrder.default(0), active: z.boolean().default(true) });
const subcategoryPatch = subcategoryBody.omit({ slug: true }).partial();
const groupBody = z.strictObject({ name: text(80), productIds: z.array(uuid).max(40).optional() });

/** What a ready-made chat answer may contain; the app fills these in with the live values. */
export const CHAT_PLACEHOLDERS = ['delivery_fee', 'free_delivery_min', 'add_items_minutes', 'coupons', 'support_hours'] as const;
/** Screens a chat answer can offer as a button. "order_status" answers with the customer's latest order instead. */
export const CHAT_ACTIONS = ['help', 'orders', 'deals', 'payments', 'addresses', 'notifications', 'order_status'] as const;
const replyTemplate = z.string().trim().min(1).max(1000).superRefine((t, ctx) => {
  for (const m of t.matchAll(/\{([^{}]*)\}/g)) {
    if (!(CHAT_PLACEHOLDERS as readonly string[]).includes(m[1]!)) ctx.addIssue({ code: 'custom', message: `Unknown placeholder {${m[1]}}. Allowed: ${CHAT_PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}` });
  }
});
const chatRuleBody = z.strictObject({
  topic: z.string().regex(/^[a-z0-9_]{2,40}$/),
  // Customers' words are compared from the start of each word, so "deliver" also matches "delivery".
  matchTerms: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9 ]{2,30}$/)).min(1).max(40),
  reply: replyTemplate, action: z.enum(CHAT_ACTIONS).nullable().default(null),
  // Higher priority is checked first. Below zero = small talk, used only when no product matches either.
  priority: z.number().int().min(-100).max(1000).default(50), active: z.boolean().default(true),
});

/** Super Admin API, part 2: everything the owner manages without a developer – categories, chat answers, removals, reports, history. */
@Controller('v1/admin')
@Roles('super_admin')
export class AdminManageController {
  constructor(private readonly db: Db, private readonly catalogue: CatalogueService, @Inject(CONFIG) private readonly config: Config) {}

  private async picture(q: Queryable, id: string | null | undefined) {
    if (!id) return;
    if (!(await q.query(`SELECT 1 FROM media_assets WHERE id=$1 AND purpose='category' AND visibility='public' AND mime_type LIKE 'image/%'`, [id])).rows[0]) {
      throw badRequest('image_invalid', 'Use a picture uploaded as a category picture.');
    }
  }

  // ----- categories and sub-categories -----
  @Get('categories')
  async categories() {
    const rows = (await this.db.query(
      `SELECT c.id, c.slug, c.name, c.tagline, c.tone, c.sort_order AS "sortOrder", c.active, c.image_id AS "imageId", c.banner_id AS "bannerId",
              im.storage_key AS image, bn.storage_key AS banner,
              (SELECT count(*)::int FROM products p WHERE p.category_id = c.id) AS "productCount",
              COALESCE((SELECT json_agg(json_build_object('id', s.id, 'slug', s.slug, 'name', s.name, 'sortOrder', s.sort_order, 'active', s.active,
                         'productCount', (SELECT count(*) FROM products p WHERE p.subcategory_id = s.id)) ORDER BY s.sort_order, s.name)
                 FROM subcategories s WHERE s.category_id = c.id), '[]') AS subcategories
         FROM categories c LEFT JOIN media_assets im ON im.id = c.image_id LEFT JOIN media_assets bn ON bn.id = c.banner_id
        ORDER BY c.sort_order, c.name`)).rows;
    return rows.map((c) => ({ ...c, image: this.catalogue.url(c.image), banner: this.catalogue.url(c.banner) }));
  }

  @Post('categories')
  async createCategory(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(categoryBody, body);
    await this.picture(this.db, b.imageId);
    await this.picture(this.db, b.bannerId);
    try {
      const c = await this.db.one<{ id: string }>(
        `INSERT INTO categories(slug, name, tagline, tone, image_id, banner_id, sort_order, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [b.slug, b.name, b.tagline, b.tone, b.imageId ?? null, b.bannerId ?? null, b.sortOrder, b.active]);
      await writeAudit(this.db, a, 'category.create', 'category', c!.id, b);
      return { id: c!.id, slug: b.slug };
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('category_exists', 'A category with this web name already exists.');
      throw e;
    }
  }

  /** Switching a category off hides it and all its products from customers at once; switching it on brings them back. */
  @Patch('categories/:id')
  async patchCategory(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(categoryPatch, body);
    await this.picture(this.db, b.imageId);
    await this.picture(this.db, b.bannerId);
    const { sets, values } = setClause({
      name: ['name', b.name], tagline: ['tagline', b.tagline], tone: ['tone', b.tone], image: ['image_id', b.imageId], banner: ['banner_id', b.bannerId],
      sort: ['sort_order', b.sortOrder], active: ['active', b.active],
    }, 2);
    if (sets.length === 0) throw badRequest('invalid_input', 'Nothing to change.');
    const r = await this.db.query(`UPDATE categories SET ${sets.join(', ')} WHERE id=$1`, [idParam(id), ...values]);
    if (r.rowCount === 0) throw notFound('Category not found.');
    await writeAudit(this.db, a, 'category.update', 'category', id, b);
    return { id, updated: true };
  }

  @Delete('categories/:id') @HttpCode(204)
  async deleteCategory(@CurrentActor() a: Actor, @Param('id') id: string) {
    idParam(id);
    await this.db.tx(async (tx) => {
      const c = await tx.one<{ slug: string; products: number }>(
        `SELECT c.slug, (SELECT count(*)::int FROM products p WHERE p.category_id=c.id) AS products FROM categories c WHERE c.id=$1 FOR UPDATE`, [id]);
      if (!c) throw notFound('Category not found.');
      if (c.products > 0) throw conflict('category_in_use', 'This category still has products. Move or delete them first, or switch the category off.');
      await tx.query(`UPDATE banners SET category_id = NULL WHERE category_id=$1`, [id]);
      await tx.query(`DELETE FROM subcategories WHERE category_id=$1`, [id]);
      await tx.query(`DELETE FROM categories WHERE id=$1`, [id]);
      await writeAudit(tx, a, 'category.delete', 'category', id, { slug: c.slug });
    });
  }

  @Post('categories/:id/subcategories')
  async createSubcategory(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(subcategoryBody, body);
    try {
      const s = await this.db.one<{ id: string }>(
        `INSERT INTO subcategories(category_id, slug, name, sort_order, active) SELECT c.id, $2, $3, $4, $5 FROM categories c WHERE c.id=$1 RETURNING id`,
        [idParam(id), b.slug, b.name, b.sortOrder, b.active]);
      if (!s) throw notFound('Category not found.');
      await writeAudit(this.db, a, 'subcategory.create', 'subcategory', s.id, { ...b, categoryId: id });
      return { id: s.id, slug: b.slug };
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('subcategory_exists', 'This category already has a sub-category with this web name.');
      throw e;
    }
  }

  @Patch('subcategories/:id')
  async patchSubcategory(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(subcategoryPatch, body);
    const { sets, values } = setClause({ name: ['name', b.name], sort: ['sort_order', b.sortOrder], active: ['active', b.active] }, 2);
    if (sets.length === 0) throw badRequest('invalid_input', 'Nothing to change.');
    const r = await this.db.query(`UPDATE subcategories SET ${sets.join(', ')} WHERE id=$1`, [idParam(id), ...values]);
    if (r.rowCount === 0) throw notFound('Sub-category not found.');
    await writeAudit(this.db, a, 'subcategory.update', 'subcategory', id, b);
    return { id, updated: true };
  }

  @Delete('subcategories/:id') @HttpCode(204)
  async deleteSubcategory(@CurrentActor() a: Actor, @Param('id') id: string) {
    try {
      const r = await this.db.one<{ slug: string }>(`DELETE FROM subcategories WHERE id=$1 RETURNING slug`, [idParam(id)]);
      if (!r) throw notFound('Sub-category not found.');
      await writeAudit(this.db, a, 'subcategory.delete', 'subcategory', id, { slug: r.slug });
    } catch (e) {
      if (isForeignKey(e)) throw conflict('subcategory_in_use', 'This sub-category still has products. Move or delete them first, or switch it off.');
      throw e;
    }
  }

  // ----- one product in full (for the edit screen), removals, picture library -----
  @Get('products/:id')
  async product(@Param('id') id: string) {
    const p = await this.db.one(
      `SELECT p.id, p.slug, p.name, p.local_name AS "localName", p.description, p.origin, p.shelf_life AS "shelfLife", p.keywords, p.tags, p.rating,
              p.active, c.slug AS category, s.slug AS subcategory, p.stock_unit AS "stockUnit", p.low_stock_limit AS "lowStockLimit", p.sort_order AS "sortOrder",
              g.name AS "varietyGroup", p.created_at AS "createdAt", p.updated_at AS "updatedAt",
              json_build_object('onHand', COALESCE(l.on_hand, 0), 'reserved', COALESCE(l.reserved, 0), 'available', COALESCE(l.available, 0), 'isLowStock', COALESCE(l.is_low_stock, false)) AS stock,
              COALESCE((SELECT json_agg(json_build_object('id', v.id, 'label', v.label, 'stockUsage', v.stock_usage, 'pricePaise', v.price_paise, 'mrpPaise', v.mrp_paise,
                         'active', v.active, 'sortOrder', v.sort_order) ORDER BY v.sort_order, v.price_paise) FROM product_variants v WHERE v.product_id=p.id), '[]') AS variants,
              COALESCE((SELECT json_agg(json_build_object('id', m.id, 'url', m.storage_key) ORDER BY pi.sort_order)
                          FROM product_images pi JOIN media_assets m ON m.id=pi.media_id WHERE pi.product_id=p.id), '[]') AS images,
              EXISTS (SELECT 1 FROM order_items oi WHERE oi.product_id=p.id) AS "everOrdered"
         FROM products p JOIN categories c ON c.id=p.category_id JOIN subcategories s ON s.id=p.subcategory_id
         LEFT JOIN variety_groups g ON g.id=p.variety_group_id LEFT JOIN inventory_levels l ON l.product_id=p.id
        WHERE p.id=$1`, [idParam(id)]);
    if (!p) throw notFound('Product not found.');
    return { ...p, images: (p.images as { id: string; url: string }[]).map((i) => ({ id: i.id, url: this.catalogue.url(i.url) })) };
  }

  /** Only a product that no order has ever contained can be deleted; anything that was sold is switched off instead, so past orders stay intact. */
  @Delete('products/:id') @HttpCode(204)
  async deleteProduct(@CurrentActor() a: Actor, @Param('id') id: string) {
    idParam(id);
    await this.db.tx(async (tx) => {
      const p = await tx.one<{ slug: string; name: string }>(`SELECT slug, name FROM products WHERE id=$1`, [id]);
      const result = (await tx.one<{ r: string }>(`SELECT delete_unused_product($1) AS r`, [id]))!.r;
      if (!p || result === 'not_found') throw notFound('Product not found.');
      if (result === 'in_use') throw conflict('product_in_use', 'This product is part of past orders and cannot be deleted. Switch it off to hide it from customers.');
      await writeAudit(tx, a, 'product.delete', 'product', id, p);
    });
  }

  @Delete('variants/:id') @HttpCode(204)
  async deleteVariant(@CurrentActor() a: Actor, @Param('id') id: string) {
    idParam(id);
    try {
      await this.db.tx(async (tx) => {
        const v = await tx.one<{ product_id: string; label: string }>(`SELECT product_id, label FROM product_variants WHERE id=$1 FOR UPDATE`, [id]);
        if (!v) throw notFound('Pack size not found.');
        const others = await tx.one<{ n: number }>(`SELECT count(*)::int AS n FROM product_variants WHERE product_id=$1 AND id<>$2`, [v.product_id, id]);
        if (others!.n === 0) throw conflict('last_variant', 'A product needs at least one pack size. Delete the product instead.');
        await tx.query(`DELETE FROM cart_items WHERE variant_id=$1`, [id]);
        await tx.query(`DELETE FROM product_variants WHERE id=$1`, [id]);
        await writeAudit(tx, a, 'variant.delete', 'variant', id, { productId: v.product_id, label: v.label });
      });
    } catch (e) {
      if (isForeignKey(e)) throw conflict('variant_in_use', 'This pack size is part of past orders and cannot be deleted. Switch it off instead.');
      throw e;
    }
  }

  /** Pictures and videos already uploaded, so the portal can offer them again instead of uploading twice. Delivery photos are never listed here. */
  @Get('media')
  async media(@Query() query: unknown) {
    const f = parse(z.strictObject({ purpose: z.enum(['product', 'category', 'banner', 'brand']).optional(), ...page }), query);
    const rows = (await this.db.query(
      `SELECT id, storage_key AS url, mime_type AS "mimeType", purpose, bytes, created_at AS "createdAt" FROM media_assets
        WHERE visibility='public' AND purpose <> 'delivery_proof' AND ($1::text IS NULL OR purpose=$1) ORDER BY created_at DESC, id LIMIT $2 OFFSET $3`,
      [f.purpose ?? null, f.limit, f.offset])).rows;
    return rows.map((m) => ({ ...m, url: this.catalogue.url(m.url) }));
  }

  // ----- "More types of…" groups -----
  @Get('variety-groups')
  async varietyGroups() {
    return (await this.db.query(
      `SELECT g.id, g.name, COALESCE((SELECT json_agg(json_build_object('id', p.id, 'slug', p.slug, 'name', p.name, 'active', p.active) ORDER BY p.sort_order, p.name)
                                        FROM products p WHERE p.variety_group_id=g.id), '[]') AS products
         FROM variety_groups g ORDER BY g.name`)).rows;
  }

  private async setGroupProducts(q: Queryable, groupId: string, productIds: string[]) {
    const found = (await q.query(`SELECT id FROM products WHERE id = ANY($1::uuid[])`, [productIds])).rows.length;
    if (found !== new Set(productIds).size) throw badRequest('product_invalid', 'One of the chosen products does not exist.');
    await q.query(`UPDATE products SET variety_group_id = NULL, updated_at = now() WHERE variety_group_id=$1 AND id <> ALL($2::uuid[])`, [groupId, productIds]);
    await q.query(`UPDATE products SET variety_group_id = $1, updated_at = now() WHERE id = ANY($2::uuid[])`, [groupId, productIds]);
  }

  @Post('variety-groups')
  async createGroup(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(groupBody, body);
    try {
      return await this.db.tx(async (tx) => {
        const g = (await tx.one<{ id: string }>(`INSERT INTO variety_groups(name) VALUES ($1) RETURNING id`, [b.name]))!;
        if (b.productIds) await this.setGroupProducts(tx, g.id, b.productIds);
        await writeAudit(tx, a, 'variety_group.create', 'variety_group', g.id, b);
        return { id: g.id, name: b.name };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('variety_group_exists', 'A group with this name already exists.');
      throw e;
    }
  }

  /** productIds, when sent, becomes the complete list of products in the group. */
  @Patch('variety-groups/:id')
  async patchGroup(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(groupBody.partial(), body);
    if (b.name === undefined && b.productIds === undefined) throw badRequest('invalid_input', 'Nothing to change.');
    idParam(id);
    try {
      await this.db.tx(async (tx) => {
        const r = await tx.query(`UPDATE variety_groups SET name = COALESCE($2, name) WHERE id=$1`, [id, b.name ?? null]);
        if (r.rowCount === 0) throw notFound('Group not found.');
        if (b.productIds) await this.setGroupProducts(tx, id, b.productIds);
        await writeAudit(tx, a, 'variety_group.update', 'variety_group', id, b);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('variety_group_exists', 'A group with this name already exists.');
      throw e;
    }
    return { id, updated: true };
  }

  @Delete('variety-groups/:id') @HttpCode(204)
  async deleteGroup(@CurrentActor() a: Actor, @Param('id') id: string) {
    idParam(id);
    await this.db.tx(async (tx) => {
      await tx.query(`UPDATE products SET variety_group_id = NULL, updated_at = now() WHERE variety_group_id=$1`, [id]);
      const g = await tx.one<{ name: string }>(`DELETE FROM variety_groups WHERE id=$1 RETURNING name`, [id]);
      if (!g) throw notFound('Group not found.');
      await writeAudit(tx, a, 'variety_group.delete', 'variety_group', id, g);
    });
  }

  // ----- removing offers -----
  /** A coupon that a customer has already used is kept for the order records; switch it off instead. */
  @Delete('coupons/:id') @HttpCode(204)
  async deleteCoupon(@CurrentActor() a: Actor, @Param('id') id: string) {
    idParam(id);
    try {
      await this.db.tx(async (tx) => {
        await tx.query(`UPDATE carts SET coupon_id = NULL WHERE coupon_id=$1`, [id]);
        const c = await tx.one<{ code: string }>(`DELETE FROM coupons WHERE id=$1 RETURNING code`, [id]);
        if (!c) throw notFound('Coupon not found.');
        await writeAudit(tx, a, 'coupon.delete', 'coupon', id, c);
      });
    } catch (e) {
      if (isForeignKey(e)) throw conflict('coupon_in_use', 'This coupon was used on past orders and cannot be deleted. Switch it off instead.');
      throw e;
    }
  }

  @Delete('banners/:id') @HttpCode(204)
  async deleteBanner(@CurrentActor() a: Actor, @Param('id') id: string) {
    const b = await this.db.one<{ title: string }>(`DELETE FROM banners WHERE id=$1 RETURNING title`, [idParam(id)]);
    if (!b) throw notFound('Banner not found.');
    await writeAudit(this.db, a, 'banner.delete', 'banner', id, b);
  }

  // ----- ready-made chat answers -----
  @Get('chatbot-rules')
  async chatRules() {
    const rules = (await this.db.query(
      `SELECT id, topic, match_terms AS "matchTerms", replace(reply_template, '\\n', E'\\n') AS reply, action_key AS action, priority, active, updated_at AS "updatedAt"
         FROM chatbot_rules ORDER BY priority DESC, topic`)).rows;
    return { placeholders: CHAT_PLACEHOLDERS, actions: CHAT_ACTIONS, rules };
  }

  @Post('chatbot-rules')
  async createChatRule(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(chatRuleBody, body);
    try {
      const r = await this.db.one<{ id: string }>(
        `INSERT INTO chatbot_rules(topic, match_terms, reply_template, action_key, priority, active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [b.topic, b.matchTerms, b.reply, b.action, b.priority, b.active]);
      await writeAudit(this.db, a, 'chat_rule.create', 'chat_rule', r!.id, b);
      return { id: r!.id, topic: b.topic };
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('chat_rule_exists', 'An answer with this topic name already exists.');
      throw e;
    }
  }

  @Patch('chatbot-rules/:id')
  async patchChatRule(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(chatRuleBody.partial(), body);
    const { sets, values } = setClause({
      topic: ['topic', b.topic], terms: ['match_terms', b.matchTerms], reply: ['reply_template', b.reply], action: ['action_key', b.action],
      priority: ['priority', b.priority], active: ['active', b.active],
    }, 2);
    if (sets.length === 0) throw badRequest('invalid_input', 'Nothing to change.');
    try {
      const r = await this.db.query(`UPDATE chatbot_rules SET ${[...sets, 'updated_at = now()'].join(', ')} WHERE id=$1`, [idParam(id), ...values]);
      if (r.rowCount === 0) throw notFound('Chat answer not found.');
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('chat_rule_exists', 'An answer with this topic name already exists.');
      throw e;
    }
    await writeAudit(this.db, a, 'chat_rule.update', 'chat_rule', id, b);
    return { id, updated: true };
  }

  @Delete('chatbot-rules/:id') @HttpCode(204)
  async deleteChatRule(@CurrentActor() a: Actor, @Param('id') id: string) {
    const r = await this.db.one<{ topic: string }>(`DELETE FROM chatbot_rules WHERE id=$1 RETURNING topic`, [idParam(id)]);
    if (!r) throw notFound('Chat answer not found.');
    await writeAudit(this.db, a, 'chat_rule.delete', 'chat_rule', id, r);
  }

  // ----- pages and settings as the admin sees them (drafts included) -----
  @Get('pages')
  async pages() {
    return (await this.db.query(
      `SELECT p.slug, p.title, p.published, p.updated_at AS "updatedAt", a.display_name AS "updatedBy"
         FROM content_pages p LEFT JOIN accounts a ON a.id=p.updated_by ORDER BY p.slug`)).rows;
  }

  @Get('pages/:slug')
  async pageOne(@Param('slug') s: string) {
    const p = await this.db.one(`SELECT slug, title, body, published, updated_at AS "updatedAt" FROM content_pages WHERE slug=$1`, [parse(slug, s)]);
    if (!p) throw notFound('Page not found.');
    return p;
  }

  @Delete('pages/:slug') @HttpCode(204)
  async deletePage(@CurrentActor() a: Actor, @Param('slug') s: string) {
    const p = await this.db.one<{ title: string }>(`DELETE FROM content_pages WHERE slug=$1 RETURNING title`, [parse(slug, s)]);
    if (!p) throw notFound('Page not found.');
    await writeAudit(this.db, a, 'page.delete', 'page', null, { slug: s, title: p.title });
  }

  @Get('settings')
  async settings() {
    const rows = (await this.db.query<{ key: string; value: unknown; updatedAt: string }>(`SELECT key, value, updated_at AS "updatedAt" FROM app_settings ORDER BY key`)).rows;
    return Object.fromEntries(rows.map((r) => [r.key, { value: r.value, updatedAt: r.updatedAt }]));
  }

  // ----- one customer in full -----
  @Get('customers/:id')
  async customer(@Param('id') id: string) {
    const c = await this.db.one(
      `SELECT a.id, a.display_name AS name, a.phone_e164 AS phone, a.email, a.active, a.created_at AS "joinedAt",
              COALESCE(pr.whatsapp_opt_in, false) AS "whatsappOptIn",
              (SELECT count(*)::int FROM orders o WHERE o.customer_id=a.id) AS "orderCount",
              (SELECT COALESCE(sum(o.total_paise), 0)::bigint FROM orders o WHERE o.customer_id=a.id AND o.status='delivered') AS "deliveredSpendPaise",
              COALESCE((SELECT json_agg(json_build_object('id', d.id, 'label', d.label, 'recipientName', d.recipient_name, 'phone', d.phone_e164, 'house', d.house,
                         'street', d.street, 'landmark', d.landmark, 'city', d.city, 'state', d.state, 'pincode', d.pincode, 'isDefault', d.is_default)
                         ORDER BY d.is_default DESC, d.created_at) FROM addresses d WHERE d.account_id=a.id), '[]') AS addresses,
              COALESCE((SELECT json_agg(x ORDER BY x."placedAt" DESC) FROM (
                         SELECT o.id, 'RC' || o.order_number AS number, o.status, o.total_paise AS "totalPaise", o.placed_at AS "placedAt"
                           FROM orders o WHERE o.customer_id=a.id ORDER BY o.placed_at DESC LIMIT 20) x), '[]') AS "recentOrders"
         FROM accounts a JOIN account_roles r ON r.account_id=a.id AND r.role_code='customer'
         LEFT JOIN customer_preferences pr ON pr.account_id=a.id WHERE a.id=$1`, [idParam(id)]);
    if (!c) throw notFound('Customer not found.');
    return c;
  }

  // ----- history of changes -----
  @Get('audit-log')
  async auditLog(@Query() query: unknown) {
    const f = parse(z.strictObject({
      entityType: z.string().regex(/^[a-z_]{2,40}$/).optional(), entityId: uuid.optional(), actorId: uuid.optional(),
      from: day.optional(), to: day.optional(), ...page,
    }), query);
    const tz = this.config.timezone;
    const where = `($1::text IS NULL OR l.entity_type=$1) AND ($2::uuid IS NULL OR l.entity_id=$2) AND ($3::uuid IS NULL OR l.actor_id=$3)
        AND ($4::date IS NULL OR l.created_at >= ($4::date::timestamp AT TIME ZONE $6))
        AND ($5::date IS NULL OR l.created_at < (($5::date + 1)::timestamp AT TIME ZONE $6))`;
    const args = [f.entityType ?? null, f.entityId ?? null, f.actorId ?? null, f.from ?? null, f.to ?? null, tz];
    const total = (await this.db.one<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs l WHERE ${where}`, args))!.n;
    const items = (await this.db.query(
      `SELECT l.id, l.action, l.entity_type AS "entityType", l.entity_id AS "entityId", l.safe_changes AS changes, l.created_at AS "createdAt",
              CASE WHEN a.id IS NULL THEN NULL ELSE json_build_object('id', a.id, 'name', a.display_name) END AS actor
         FROM audit_logs l LEFT JOIN accounts a ON a.id=l.actor_id WHERE ${where}
        ORDER BY l.created_at DESC, l.id LIMIT $7 OFFSET $8`, [...args, f.limit, f.offset])).rows;
    return { total, items };
  }

  // ----- sales report -----
  /**
   * Orders are counted on the day they were placed, in the shop's time zone. "Sales" is the bill total of every order
   * that was not cancelled; "delivered" figures count only orders already handed over.
   */
  @Get('reports/sales')
  async salesReport(@Query() query: unknown) {
    const f = parse(z.strictObject({ from: day.optional(), to: day.optional() }), query);
    const tz = this.config.timezone;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
    const to = f.to ?? today;
    const from = f.from ?? new Date(Date.parse(`${to}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10);
    const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
    if (span < 0) throw badRequest('invalid_input', 'The end date is before the start date.');
    if (span > 366) throw badRequest('invalid_input', 'Choose a period of one year or less.');
    const inRange = `SELECT id, status, total_paise, discount_paise, delivery_fee_paise, (placed_at AT TIME ZONE $3)::date AS day FROM orders
                      WHERE placed_at >= ($1::date::timestamp AT TIME ZONE $3) AND placed_at < (($2::date + 1)::timestamp AT TIME ZONE $3)`;
    const args = [from, to, tz];
    const totals = (await this.db.one(
      `WITH o AS (${inRange})
       SELECT count(*)::int AS orders, count(*) FILTER (WHERE status='cancelled')::int AS "cancelledOrders",
              count(*) FILTER (WHERE status='delivered')::int AS "deliveredOrders",
              COALESCE(sum(total_paise) FILTER (WHERE status<>'cancelled'), 0)::bigint AS "salesPaise",
              COALESCE(sum(total_paise) FILTER (WHERE status='delivered'), 0)::bigint AS "deliveredSalesPaise",
              COALESCE(sum(discount_paise) FILTER (WHERE status<>'cancelled'), 0)::bigint AS "discountPaise",
              COALESCE(sum(delivery_fee_paise) FILTER (WHERE status<>'cancelled'), 0)::bigint AS "deliveryFeesPaise",
              COALESCE(round(avg(total_paise) FILTER (WHERE status<>'cancelled')), 0)::bigint AS "averageOrderPaise"
         FROM o`, args))!;
    const days = (await this.db.query(
      `WITH o AS (${inRange})
       SELECT to_char(d, 'YYYY-MM-DD') AS date, count(o.id)::int AS orders, count(o.id) FILTER (WHERE o.status='cancelled')::int AS "cancelledOrders",
              COALESCE(sum(o.total_paise) FILTER (WHERE o.status<>'cancelled'), 0)::bigint AS "salesPaise"
         FROM generate_series($1::date, $2::date, interval '1 day') d LEFT JOIN o ON o.day = d::date GROUP BY d ORDER BY d`, args)).rows;
    const topProducts = (await this.db.query(
      `WITH o AS (${inRange})
       SELECT i.product_id AS "productId", max(i.product_name) AS name, sum(i.quantity)::int AS packs,
              sum(i.quantity * i.unit_price_paise)::bigint AS "salesPaise"
         FROM order_items i JOIN o ON o.id=i.order_id AND o.status<>'cancelled'
        GROUP BY i.product_id ORDER BY "salesPaise" DESC, name LIMIT 10`, args)).rows;
    const categories = (await this.db.query(
      `WITH o AS (${inRange})
       SELECT c.slug, c.name, sum(i.quantity)::int AS packs, sum(i.quantity * i.unit_price_paise)::bigint AS "salesPaise"
         FROM order_items i JOIN o ON o.id=i.order_id AND o.status<>'cancelled' JOIN products p ON p.id=i.product_id JOIN categories c ON c.id=p.category_id
        GROUP BY c.id ORDER BY "salesPaise" DESC`, args)).rows;
    return { from, to, timezone: tz, totals, days, topProducts, categories };
  }
}
