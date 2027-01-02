import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { AuthService } from '../auth/auth.service';
import { CatalogueService } from '../catalogue/catalogue.service';
import { Actor, CurrentActor, Roles, badRequest, conflict, idParam, normalisePhone, notFound, parse, phoneSchema, uuid } from '../common/http';
import { Db, Queryable, isUniqueViolation } from '../db';
import { notifyAdmins } from '../notify/notify';

const text = (max: number) => z.string().trim().min(1).max(max);
const emailSchema = z.string().trim().pipe(z.email().max(200));
const addressBody = z.strictObject({
  label: z.enum(['Home', 'Work', 'Other']), recipientName: text(80), phone: phoneSchema, house: text(120), societyId: uuid.optional(),
  landmark: z.string().trim().max(120).optional(), pincode: z.string().regex(/^[0-9]{6}$/).optional(),
  // Typed by hand in older apps; now they follow from the chosen society.
  street: z.string().max(160).optional(), city: z.string().max(80).optional(), state: z.string().max(80).optional(),
  latitude: z.number().min(-90).max(90).optional(), longitude: z.number().min(-180).max(180).optional(), isDefault: z.boolean().optional(),
});
const prefsBody = z.strictObject({
  theme: z.enum(['light', 'dark']).optional(), orderUpdates: z.boolean().optional(), offers: z.boolean().optional(),
  newProducts: z.boolean().optional(), promotions: z.boolean().optional(), whatsappOptIn: z.boolean().optional(),
  societyId: uuid.optional(),
});
const ADDRESSES = `SELECT a.id, a.label, a.recipient_name AS "recipientName", a.phone_e164 AS phone, a.house, COALESCE(y.name || ', ' || s.name, a.street) AS street, a.landmark,
        a.city, a.state, a.pincode, a.latitude, a.longitude, a.is_default AS "isDefault", a.society_id AS "societyId", y.name AS society, s.name AS sector,
        COALESCE(y.active AND s.active, false) AS "canDeliver"
   FROM addresses a LEFT JOIN delivery_societies y ON y.id=a.society_id LEFT JOIN delivery_sectors s ON s.id=y.sector_id`;
const PREF_COLS = `theme, order_updates AS "orderUpdates", offers, new_products AS "newProducts", promotions, whatsapp_opt_in AS "whatsappOptIn", society_id AS "societyId",
  (SELECT json_build_object('sector', r.sector, 'society', r.society, 'city', r.city) FROM delivery_area_requests r WHERE r.account_id=customer_preferences.account_id) AS "areaRequest"`;
const areaRequestBody = z.strictObject({ sector: text(80), society: text(160), city: text(80) });
const MAX_ADDRESSES = 20;
// Every sector on the delivery list is in Greater Faridabad.
const CITY = 'Faridabad';
const STATE = 'Haryana';

/** Everything here is scoped to the signed-in account's own id; no endpoint accepts another customer's id. */
@Controller('v1/me')
export class CustomerController {
  constructor(private readonly db: Db, private readonly auth: AuthService, private readonly catalogue: CatalogueService) {}

  @Get()
  me(@CurrentActor() a: Actor) {
    return this.auth.profile(a.id);
  }

  /** Adds a verified mobile number (needed after Google sign-in, for delivery and WhatsApp):
   *  { phone, code } with the RocksCart SMS code, or { idToken } from Firebase phone sign-in. */
  @Put('phone')
  phone(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(z.union([
      z.strictObject({ idToken: z.string().min(100).max(5000) }),
      z.strictObject({ phone: phoneSchema, code: z.string().regex(/^\d{4,8}$/) }),
    ]), body);
    return 'idToken' in b ? this.auth.attachPhone(a.id, b.idToken) : this.auth.attachPhoneByCode(a.id, b.phone, b.code);
  }

  /** Sends a code to the email the customer wants to add or change to. */
  @Post('email/code') @Roles('customer') @HttpCode(200)
  emailCode(@CurrentActor() a: Actor, @Body() body: unknown) {
    return this.auth.requestEmailCode(a.id, parse(z.strictObject({ email: emailSchema }), body).email);
  }

  /** Saves the email with the code sent to it. Ordering needs an email verified this way or by Google sign-in. */
  @Put('email') @Roles('customer')
  verifyEmail(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(z.strictObject({ email: emailSchema, code: z.string().regex(/^\d{4,8}$/) }), body);
    return this.auth.verifyEmail(a.id, b.email, b.code);
  }

  @Patch()
  async update(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(z.strictObject({ name: text(80).optional(), email: z.string().email().max(200).nullable().optional() }), body);
    const email = b.email?.toLowerCase() ?? null;
    try {
      await this.db.tx(async (tx) => {
        const now = (await tx.one<{ email: string | null; phone_e164: string | null }>(`SELECT email, phone_e164 FROM accounts WHERE id=$1 FOR UPDATE`, [a.id]))!;
        const change = b.email !== undefined && email !== now.email;
        // Without a mobile number the email is the only way in (Google sign-in), so changing it would lock the customer out.
        if (change && !now.phone_e164) throw conflict('email_is_sign_in', 'You sign in with this email. Add your mobile number first, then you can change it.');
        await tx.query(
          `UPDATE accounts SET display_name = COALESCE($2, display_name), email = CASE WHEN $3 THEN $4 ELSE email END,
                  email_verified = CASE WHEN $3 THEN false ELSE email_verified END, updated_at = now() WHERE id=$1`,
          [a.id, b.name ?? null, change, email]);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('email_taken', 'This email is already in use.');
      throw e;
    }
    return this.auth.profile(a.id);
  }

  /**
   * Deletes the customer's account (Play Store and App Store rule): the name, phone and email are erased, saved
   * addresses, wishlist, cart, devices and sign-ins are removed, and past orders keep only what tax records need
   * (amounts and items) with the delivery name and phone wiped. Refused while an order is still on its way.
   */
  @Delete() @Roles('customer') @HttpCode(204)
  async deleteAccount(@CurrentActor() a: Actor) {
    await this.db.tx(async (tx) => {
      // Same lock as checkout, so an order cannot slip in while the account is being erased.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`checkout:${a.id}`]);
      const open = await tx.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM orders WHERE customer_id=$1 AND status IN ('placed','packed','out_for_delivery')`, [a.id]);
      if (open && open.n > 0) throw conflict('orders_in_progress', 'Please wait until your current order is delivered or cancelled, then delete your account.');
      for (const [table, col] of [['addresses', 'account_id'], ['device_tokens', 'account_id'], ['wishlists', 'account_id'], ['carts', 'customer_id'],
        ['saved_payment_methods', 'account_id'], ['email_challenges', 'account_id'], ['customer_preferences', 'account_id'], ['delivery_area_requests', 'account_id']] as const) {
        await tx.query(`DELETE FROM ${table} WHERE ${col}=$1`, [a.id]);
      }
      await tx.query(
        `UPDATE orders SET address_snapshot = address_snapshot - 'recipientName' - 'phone' - 'house' - 'street' - 'landmark' - 'latitude' - 'longitude'
                                             || '{"recipientName":"Deleted customer"}'::jsonb
          WHERE customer_id=$1`, [a.id]);
      await tx.query(`UPDATE auth_sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL`, [a.id]);
      await tx.query(
        `UPDATE accounts SET phone_e164=NULL, email='deleted-' || id || '@deleted.invalid', display_name='Deleted customer',
                password_hash=NULL, active=false, updated_at=now() WHERE id=$1`, [a.id]);
    });
  }

  /** The app calls this about once a minute while it is open, for "Customers live now". */
  @Post('live') @Roles('customer') @HttpCode(204)
  async live(@CurrentActor() a: Actor) {
    await this.db.query(`UPDATE accounts SET last_seen_at=now() WHERE id=$1`, [a.id]);
  }

  // ----- notification and theme preferences -----
  @Get('preferences') @Roles('customer')
  async prefs(@CurrentActor() a: Actor) {
    await this.db.query(`INSERT INTO customer_preferences(account_id) VALUES ($1) ON CONFLICT DO NOTHING`, [a.id]);
    return this.db.one(`SELECT ${PREF_COLS} FROM customer_preferences WHERE account_id=$1`, [a.id]);
  }

  @Patch('preferences') @Roles('customer')
  async setPrefs(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(prefsBody, body);
    if (b.societyId) {
      await this.society(this.db, b.societyId);
      // They found their society after all.
      await this.db.query(`UPDATE delivery_area_requests SET done_at=now() WHERE account_id=$1 AND done_at IS NULL`, [a.id]);
    }
    await this.db.query(`INSERT INTO customer_preferences(account_id) VALUES ($1) ON CONFLICT DO NOTHING`, [a.id]);
    // Turning WhatsApp on records when and where the customer agreed; turning it off takes effect on the next message.
    await this.db.query(
      `UPDATE customer_preferences SET theme = COALESCE($2, theme), order_updates = COALESCE($3, order_updates), offers = COALESCE($4, offers),
              new_products = COALESCE($5, new_products), promotions = COALESCE($6, promotions),
              whatsapp_consent_at = CASE WHEN $7 IS TRUE AND NOT whatsapp_opt_in THEN now() ELSE whatsapp_consent_at END,
              whatsapp_consent_source = CASE WHEN $7 IS TRUE AND NOT whatsapp_opt_in THEN 'app_settings' ELSE whatsapp_consent_source END,
              whatsapp_opt_in = COALESCE($7, whatsapp_opt_in), society_id = COALESCE($8, society_id), updated_at = now()
        WHERE account_id=$1`,
      [a.id, b.theme ?? null, b.orderUpdates ?? null, b.offers ?? null, b.newProducts ?? null, b.promotions ?? null, b.whatsappOptIn ?? null, b.societyId ?? null]);
    return this.db.one(`SELECT ${PREF_COLS} FROM customer_preferences WHERE account_id=$1`, [a.id]);
  }

  /** "We don't deliver in your area yet": where this customer lives, for the shop to see who is waiting and where. */
  @Put('area-request') @Roles('customer')
  async areaRequest(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(areaRequestBody, body);
    await this.db.tx(async (tx) => {
      const r = (await tx.one<{ id: string }>(
        `INSERT INTO delivery_area_requests(account_id, sector, society, city) VALUES ($1,$2,$3,$4)
         ON CONFLICT (account_id) DO UPDATE SET sector=$2, society=$3, city=$4, requested_at=now(), done_at=NULL RETURNING id`,
        [a.id, b.sector, b.society, b.city]))!;
      // At most one a day for each customer. It names the place only: the person's details stay on the list, where they can be erased.
      await notifyAdmins(tx, {
        eventType: 'area_request', dedupeKey: `area_request:${r.id}:${new Date().toISOString().slice(0, 10)}`,
        title: `Delivery wanted in ${b.sector}`,
        body: `A customer in ${b.sector}, ${b.city} is outside our delivery areas. See Area requests for their details.`,
      });
    });
    return b;
  }

  // ----- addresses -----
  /** Only a sector and society on the delivery list can be chosen; the pincode decides nothing. */
  private async society(q: Queryable, id: string | undefined) {
    if (!id) throw badRequest('area_required', 'Please choose your sector and society. If you cannot see them, update the app.');
    const s = (await q.query<{ id: string; street: string }>(
      `SELECT y.id, y.name || ', ' || s.name AS street FROM delivery_societies y JOIN delivery_sectors s ON s.id=y.sector_id WHERE y.id=$1 AND y.active AND s.active`, [id])).rows[0];
    if (!s) throw badRequest('area_unavailable', "We don't deliver in your area yet.");
    return s;
  }

  @Get('addresses') @Roles('customer')
  async addresses(@CurrentActor() a: Actor) {
    return (await this.db.query(`${ADDRESSES} WHERE a.account_id=$1 ORDER BY a.is_default DESC, a.created_at DESC`, [a.id])).rows;
  }

  @Post('addresses') @Roles('customer')
  async addAddress(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(addressBody, body);
    const phone = normalisePhone(b.phone);
    return this.db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`addresses:${a.id}`]);
      const count = (await tx.one<{ n: number }>(`SELECT count(*)::int AS n FROM addresses WHERE account_id=$1`, [a.id]))!.n;
      if (count >= MAX_ADDRESSES) throw badRequest('too_many_addresses', `You can save up to ${MAX_ADDRESSES} addresses.`);
      const makeDefault = b.isDefault === true || count === 0; // the first address is always the default
      if (makeDefault) await tx.query(`UPDATE addresses SET is_default=false WHERE account_id=$1 AND is_default`, [a.id]);
      const area = await this.society(tx, b.societyId);
      const made = (await tx.one<{ id: string }>(
        `INSERT INTO addresses(account_id, label, recipient_name, phone_e164, house, street, landmark, city, state, pincode, latitude, longitude, is_default, society_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [a.id, b.label, b.recipientName, phone, b.house, area.street, b.landmark || null, CITY, STATE, b.pincode ?? null, b.latitude ?? null, b.longitude ?? null, makeDefault, area.id]))!;
      return tx.one(`${ADDRESSES} WHERE a.id=$1`, [made.id]);
    });
  }

  @Put('addresses/:id') @Roles('customer')
  async editAddress(@CurrentActor() a: Actor, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(addressBody, body);
    const phone = normalisePhone(b.phone);
    return this.db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`addresses:${a.id}`]);
      if (b.isDefault === true) await tx.query(`UPDATE addresses SET is_default=false WHERE account_id=$1 AND is_default AND id <> $2`, [a.id, idParam(id)]);
      const area = await this.society(tx, b.societyId);
      const r = await tx.query(
        `UPDATE addresses SET label=$3, recipient_name=$4, phone_e164=$5, house=$6, street=$7, landmark=$8, city=$9, state=$10, pincode=$11,
                latitude=$12, longitude=$13, is_default = is_default OR $14, society_id=$15
          WHERE id=$1 AND account_id=$2`,
        [idParam(id), a.id, b.label, b.recipientName, phone, b.house, area.street, b.landmark || null, CITY, STATE, b.pincode ?? null, b.latitude ?? null, b.longitude ?? null, b.isDefault === true, area.id]);
      if (r.rowCount === 0) throw notFound('Address not found.');
      return tx.one(`${ADDRESSES} WHERE a.id=$1`, [id]);
    });
  }

  @Delete('addresses/:id') @Roles('customer') @HttpCode(204)
  async removeAddress(@CurrentActor() a: Actor, @Param('id') id: string) {
    await this.db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`addresses:${a.id}`]);
      const gone = await tx.one<{ is_default: boolean }>(`DELETE FROM addresses WHERE id=$1 AND account_id=$2 RETURNING is_default`, [idParam(id), a.id]);
      if (!gone) throw notFound('Address not found.');
      // Orders keep their own copy of the address, so deleting never changes past orders.
      if (gone.is_default) {
        await tx.query(`UPDATE addresses SET is_default=true WHERE id = (SELECT id FROM addresses WHERE account_id=$1 ORDER BY created_at DESC LIMIT 1)`, [a.id]);
      }
    });
  }

  // ----- wishlist -----
  @Get('wishlist') @Roles('customer')
  async wishlist(@CurrentActor() a: Actor) {
    const ids = (await this.db.query<{ product_id: string }>(`SELECT product_id FROM wishlists WHERE account_id=$1 ORDER BY created_at DESC`, [a.id])).rows.map((r) => r.product_id);
    if (ids.length === 0) return [];
    const { items } = await this.catalogue.products({ ids, limit: 500, offset: 0 });
    return ids.map((id) => items.find((p) => p.id === id)).filter(Boolean);
  }

  @Put('wishlist/:productId') @Roles('customer') @HttpCode(204)
  async addWish(@CurrentActor() a: Actor, @Param('productId') productId: string) {
    const r = await this.db.query(
      `INSERT INTO wishlists(account_id, product_id) SELECT $1, id FROM products WHERE id=$2 AND active ON CONFLICT DO NOTHING RETURNING product_id`, [a.id, idParam(productId)]);
    if (r.rowCount === 0 && !(await this.db.one(`SELECT 1 FROM wishlists WHERE account_id=$1 AND product_id=$2`, [a.id, productId]))) throw notFound('This product is not available.');
  }

  @Delete('wishlist/:productId') @Roles('customer') @HttpCode(204)
  async removeWish(@CurrentActor() a: Actor, @Param('productId') productId: string) {
    await this.db.query(`DELETE FROM wishlists WHERE account_id=$1 AND product_id=$2`, [a.id, idParam(productId)]);
  }

  // ----- notifications (customers, riders and Super Admins each see only their own) -----
  @Get('notifications')
  async notifications(@CurrentActor() a: Actor, @Query() query: unknown) {
    const f = parse(z.strictObject({ limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).default(0) }), query);
    const items = (await this.db.query(
      `SELECT n.id, n.event_type AS event, n.title, n.body, n.order_id AS "orderId", n.read_at IS NOT NULL AS read, n.created_at AS "createdAt",
              EXISTS (SELECT 1 FROM notification_outbox o WHERE o.notification_id=n.id AND o.channel='whatsapp' AND o.state='sent') AS "sentOnWhatsapp"
         FROM notifications n WHERE n.recipient_id=$1 ORDER BY n.created_at DESC LIMIT $2 OFFSET $3`, [a.id, f.limit, f.offset])).rows;
    const unread = (await this.db.one<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE recipient_id=$1 AND read_at IS NULL`, [a.id]))!.n;
    return { unread, items };
  }

  @Post('notifications/read') @HttpCode(204)
  async read(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(z.strictObject({ ids: z.array(uuid).max(200).optional() }), body);
    await this.db.query(
      `UPDATE notifications SET read_at=now() WHERE recipient_id=$1 AND read_at IS NULL AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))`, [a.id, b.ids ?? null]);
  }

  // ----- phone registration for push notifications -----
  @Put('devices') @HttpCode(204)
  async device(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(z.strictObject({ token: z.string().min(20).max(4096), platform: z.enum(['android', 'ios']) }), body);
    // A phone belongs to whoever signed in on it last.
    await this.db.query(
      `INSERT INTO device_tokens(account_id, platform, token) VALUES ($1,$2,$3)
       ON CONFLICT (token) DO UPDATE SET account_id=EXCLUDED.account_id, platform=EXCLUDED.platform, enabled=true, last_seen_at=now()`, [a.id, b.platform, b.token]);
  }

  @Post('devices/remove') @HttpCode(204)
  async removeDevice(@CurrentActor() a: Actor, @Body() body: unknown) {
    const b = parse(z.strictObject({ token: z.string().min(20).max(4096) }), body);
    await this.db.query(`DELETE FROM device_tokens WHERE account_id=$1 AND token=$2`, [a.id, b.token]);
  }
}
