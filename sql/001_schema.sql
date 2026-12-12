-- RocksCart: self-hosted PostgreSQL 16+ design, version 1.
-- Run once against an empty database as its migration owner. No Supabase dependency.
BEGIN;
CREATE SCHEMA rockscart;
REVOKE ALL ON SCHEMA rockscart FROM PUBLIC;
SET LOCAL search_path = rockscart, public;

CREATE TYPE order_status AS ENUM ('placed','packed','out_for_delivery','delivered','cancelled');
CREATE TYPE payment_status AS ENUM ('pending','authorized','paid','failed','refunded','partially_refunded');
CREATE TYPE notification_channel AS ENUM ('in_app','push','whatsapp');

CREATE TABLE accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164 text UNIQUE CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  email text UNIQUE CHECK (email = lower(email)),
  display_name text NOT NULL,
  password_hash text, -- Argon2id for staff; never plaintext passwords.
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (phone_e164 IS NOT NULL OR email IS NOT NULL)
);
CREATE TABLE roles (
  code text PRIMARY KEY CHECK (code IN ('customer','super_admin','rider')),
  description text NOT NULL
);
CREATE TABLE account_roles (
  account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  role_code text NOT NULL REFERENCES roles,
  granted_by uuid REFERENCES accounts,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, role_code)
);
CREATE TABLE auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  refresh_token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
CREATE TABLE otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), phone_e164 text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('login','change_phone')),
  code_digest text NOT NULL, -- Keyed HMAC; never plaintext or an unkeyed short-code hash.
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  expires_at timestamptz NOT NULL, consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), CHECK (expires_at > created_at)
);
CREATE TABLE customer_preferences (
  account_id uuid PRIMARY KEY REFERENCES accounts ON DELETE CASCADE,
  theme text NOT NULL DEFAULT 'light' CHECK (theme IN ('light','dark')),
  order_updates boolean NOT NULL DEFAULT true, offers boolean NOT NULL DEFAULT true,
  new_products boolean NOT NULL DEFAULT true, promotions boolean NOT NULL DEFAULT true,
  whatsapp_opt_in boolean NOT NULL DEFAULT false,
  whatsapp_consent_at timestamptz, whatsapp_consent_source text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT whatsapp_opt_in OR (whatsapp_consent_at IS NOT NULL AND whatsapp_consent_source IS NOT NULL))
);
CREATE TABLE addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  label text NOT NULL CHECK (label IN ('Home','Work','Other')), recipient_name text NOT NULL,
  phone_e164 text NOT NULL, house text NOT NULL, street text NOT NULL, landmark text,
  city text NOT NULL, state text NOT NULL, pincode text NOT NULL CHECK (pincode ~ '^[0-9]{6}$'),
  latitude numeric(9,6) CHECK (latitude BETWEEN -90 AND 90),
  longitude numeric(9,6) CHECK (longitude BETWEEN -180 AND 180),
  is_default boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, account_id)
);
CREATE UNIQUE INDEX one_default_address ON addresses(account_id) WHERE is_default;
CREATE TABLE device_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'fcm', platform text NOT NULL CHECK (platform IN ('android','ios')),
  token text NOT NULL UNIQUE, enabled boolean NOT NULL DEFAULT true, last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE media_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), storage_key text NOT NULL UNIQUE,
  mime_type text NOT NULL, bytes bigint NOT NULL CHECK (bytes > 0),
  visibility text NOT NULL CHECK (visibility IN ('public','private')),
  purpose text NOT NULL CHECK (purpose IN ('product','category','banner','delivery_proof','brand')),
  uploaded_by uuid REFERENCES accounts, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), slug text NOT NULL UNIQUE,
  name text NOT NULL, tagline text NOT NULL DEFAULT '', image_id uuid REFERENCES media_assets,
  banner_id uuid REFERENCES media_assets, sort_order integer NOT NULL DEFAULT 0, active boolean NOT NULL DEFAULT true
);
CREATE TABLE subcategories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), category_id uuid NOT NULL REFERENCES categories,
  slug text NOT NULL, name text NOT NULL, sort_order integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true, UNIQUE(category_id,slug), UNIQUE(id,category_id)
);
CREATE TABLE variety_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL UNIQUE
);
CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), slug text NOT NULL UNIQUE,
  category_id uuid NOT NULL REFERENCES categories,
  subcategory_id uuid NOT NULL, variety_group_id uuid REFERENCES variety_groups,
  name text NOT NULL, local_name text NOT NULL DEFAULT '', keywords text[] NOT NULL DEFAULT '{}',
  description text NOT NULL DEFAULT '', origin text NOT NULL DEFAULT '', shelf_life text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}', active boolean NOT NULL DEFAULT true,
  stock_unit text NOT NULL CHECK (stock_unit IN ('g','ml','piece')),
  low_stock_limit bigint NOT NULL DEFAULT 0 CHECK (low_stock_limit >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (subcategory_id,category_id) REFERENCES subcategories(id,category_id)
);
CREATE TABLE product_images (
  product_id uuid NOT NULL REFERENCES products ON DELETE CASCADE,
  media_id uuid NOT NULL REFERENCES media_assets, sort_order integer NOT NULL DEFAULT 0,
  PRIMARY KEY(product_id,media_id), UNIQUE(product_id,sort_order)
);
CREATE TABLE product_variants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_id uuid NOT NULL REFERENCES products,
  sku text NOT NULL UNIQUE, label text NOT NULL,
  stock_usage bigint NOT NULL CHECK (stock_usage > 0),
  price_paise bigint NOT NULL CHECK (price_paise >= 0),
  mrp_paise bigint NOT NULL CHECK (mrp_paise >= price_paise), active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0, UNIQUE(product_id,label), UNIQUE(id,product_id)
);
CREATE TABLE inventory (
  product_id uuid PRIMARY KEY REFERENCES products,
  on_hand bigint NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved bigint NOT NULL DEFAULT 0 CHECK (reserved >= 0 AND reserved <= on_hand),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE VIEW inventory_levels AS
 SELECT p.id AS product_id, p.stock_unit, i.on_hand, i.reserved,
        i.on_hand-i.reserved AS available, p.low_stock_limit,
        i.on_hand-i.reserved <= p.low_stock_limit AS is_low_stock
 FROM products p JOIN inventory i ON i.product_id=p.id;
CREATE TABLE low_stock_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_id uuid NOT NULL REFERENCES products,
  available_at_trigger bigint NOT NULL CHECK (available_at_trigger >= 0),
  threshold_at_trigger bigint NOT NULL CHECK (threshold_at_trigger >= 0),
  triggered_at timestamptz NOT NULL DEFAULT now(), acknowledged_by uuid REFERENCES accounts,
  acknowledged_at timestamptz, resolved_at timestamptz
);
CREATE UNIQUE INDEX one_open_stock_alert ON low_stock_alerts(product_id) WHERE resolved_at IS NULL;
CREATE TABLE pricing_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), effective_from timestamptz NOT NULL UNIQUE,
  delivery_fee_paise bigint NOT NULL CHECK (delivery_fee_paise >= 0),
  free_delivery_min_paise bigint NOT NULL CHECK (free_delivery_min_paise >= 0),
  add_items_window_minutes integer NOT NULL DEFAULT 30 CHECK (add_items_window_minutes > 0),
  created_by uuid REFERENCES accounts, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE coupons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE CHECK (code = upper(code)),
  title text NOT NULL, description text NOT NULL DEFAULT '',
  kind text NOT NULL CHECK (kind IN ('flat','percent')), value bigint NOT NULL CHECK (value > 0),
  min_order_paise bigint NOT NULL CHECK (min_order_paise >= 0),
  max_discount_paise bigint CHECK (max_discount_paise > 0),
  first_order_only boolean NOT NULL DEFAULT false, per_customer_limit integer CHECK (per_customer_limit > 0),
  total_limit integer CHECK (total_limit > 0), starts_at timestamptz, ends_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  CHECK (kind <> 'percent' OR value <= 100),
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
);
CREATE TABLE banners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), label text NOT NULL DEFAULT '', title text NOT NULL,
  subtitle text NOT NULL DEFAULT '', cta text NOT NULL DEFAULT '', image_id uuid NOT NULL REFERENCES media_assets,
  video_id uuid REFERENCES media_assets, category_id uuid REFERENCES categories,
  placement text NOT NULL DEFAULT 'both' CHECK (placement IN ('home','deals','both')),
  tone text NOT NULL CHECK (tone IN ('brand','sun','leaf')), sort_order integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true, starts_at timestamptz, ends_at timestamptz,
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
);
CREATE TABLE content_pages (
  slug text PRIMARY KEY, title text NOT NULL, body text NOT NULL,
  published boolean NOT NULL DEFAULT false, updated_by uuid REFERENCES accounts,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE chatbot_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), topic text NOT NULL UNIQUE,
  match_terms text[] NOT NULL, reply_template text NOT NULL, action_key text,
  priority integer NOT NULL DEFAULT 0, active boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE wishlists (
  account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(account_id,product_id)
);
CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  customer_id uuid NOT NULL REFERENCES accounts, status order_status NOT NULL DEFAULT 'placed',
  address_snapshot jsonb NOT NULL CHECK (jsonb_typeof(address_snapshot) = 'object'),
  pricing_policy_id uuid NOT NULL REFERENCES pricing_policies,
  placed_at timestamptz NOT NULL DEFAULT now(), add_items_until timestamptz NOT NULL,
  subtotal_paise bigint NOT NULL CHECK (subtotal_paise >= 0),
  delivery_fee_paise bigint NOT NULL CHECK (delivery_fee_paise >= 0),
  discount_paise bigint NOT NULL DEFAULT 0 CHECK (discount_paise >= 0 AND discount_paise <= subtotal_paise),
  total_paise bigint NOT NULL CHECK (total_paise = subtotal_paise+delivery_fee_paise-discount_paise),
  currency text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'), coupon_id uuid REFERENCES coupons,
  idempotency_key text NOT NULL, delivered_at timestamptz, cancelled_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(customer_id,idempotency_key), UNIQUE(id,customer_id),
  CHECK (add_items_until > placed_at),
  CHECK (status <> 'delivered' OR delivered_at IS NOT NULL),
  CHECK (status <> 'cancelled' OR cancelled_at IS NOT NULL)
);
CREATE TABLE carts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  add_to_order_id uuid, coupon_id uuid REFERENCES coupons, updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(customer_id),
  FOREIGN KEY (add_to_order_id,customer_id) REFERENCES orders(id,customer_id),
  CHECK (add_to_order_id IS NULL OR coupon_id IS NULL)
);
CREATE TABLE cart_items (
  cart_id uuid NOT NULL REFERENCES carts ON DELETE CASCADE, variant_id uuid NOT NULL REFERENCES product_variants,
  quantity integer NOT NULL CHECK (quantity > 0), PRIMARY KEY(cart_id,variant_id)
);
CREATE TABLE order_additions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
  requested_at timestamptz NOT NULL DEFAULT now(), status text NOT NULL CHECK (status IN ('pending','confirmed','failed')),
  idempotency_key text NOT NULL, subtotal_paise bigint NOT NULL CHECK (subtotal_paise >= 0),
  delivery_fee_paise bigint NOT NULL DEFAULT 0 CHECK (delivery_fee_paise = 0),
  discount_paise bigint NOT NULL DEFAULT 0 CHECK (discount_paise = 0),
  UNIQUE(order_id,idempotency_key), UNIQUE(id,order_id)
);
CREATE TABLE order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
  product_id uuid NOT NULL REFERENCES products, variant_id uuid NOT NULL,
  addition_id uuid, product_name text NOT NULL, variant_label text NOT NULL,
  unit_price_paise bigint NOT NULL CHECK (unit_price_paise >= 0),
  unit_mrp_paise bigint NOT NULL CHECK (unit_mrp_paise >= unit_price_paise),
  stock_usage_per_item bigint NOT NULL CHECK (stock_usage_per_item > 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  FOREIGN KEY(variant_id,product_id) REFERENCES product_variants(id,product_id),
  FOREIGN KEY(addition_id,order_id) REFERENCES order_additions(id,order_id)
);
CREATE TABLE inventory_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_id uuid NOT NULL REFERENCES products,
  order_id uuid REFERENCES orders, actor_id uuid REFERENCES accounts,
  kind text NOT NULL CHECK (kind IN ('restock','reserve','release','sale','adjustment','return')),
  on_hand_delta bigint NOT NULL, reserved_delta bigint NOT NULL,
  reason text NOT NULL, idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(), CHECK(on_hand_delta <> 0 OR reserved_delta <> 0)
);
CREATE TABLE coupon_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), coupon_id uuid NOT NULL REFERENCES coupons,
  customer_id uuid NOT NULL REFERENCES accounts, order_id uuid NOT NULL UNIQUE,
  discount_paise bigint NOT NULL CHECK (discount_paise >= 0),
  state text NOT NULL CHECK (state IN ('reserved','applied','released')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(order_id,customer_id) REFERENCES orders(id,customer_id)
);
CREATE TABLE saved_payment_methods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('upi','card')), provider text NOT NULL,
  provider_token text NOT NULL, display_label text NOT NULL,
  card_last_four text CHECK (card_last_four ~ '^[0-9]{4}$'),
  is_default boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
  -- No PAN, CVV, PIN or OTP columns. Provider tokens must be encrypted at rest.
);
CREATE UNIQUE INDEX one_default_payment ON saved_payment_methods(account_id) WHERE is_default;
CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
  addition_id uuid, method text NOT NULL CHECK (method IN ('upi','card','cod')),
  provider text NOT NULL, provider_order_id text, provider_payment_id text,
  status payment_status NOT NULL DEFAULT 'pending', amount_paise bigint NOT NULL CHECK (amount_paise >= 0),
  currency text NOT NULL DEFAULT 'INR' CHECK(currency='INR'), idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(provider,provider_payment_id), FOREIGN KEY(addition_id,order_id) REFERENCES order_additions(id,order_id)
);
CREATE TABLE payment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider text NOT NULL, provider_event_id text NOT NULL,
  payment_id uuid REFERENCES payments, event_type text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz,
  UNIQUE(provider,provider_event_id)
);
CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), payment_id uuid NOT NULL REFERENCES payments,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0), reason text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','succeeded','failed')),
  provider_refund_id text UNIQUE, idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE rider_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
  rider_id uuid NOT NULL REFERENCES accounts, assigned_by uuid NOT NULL REFERENCES accounts,
  assigned_at timestamptz NOT NULL DEFAULT now(), ended_at timestamptz,
  UNIQUE(id,order_id,rider_id), CHECK(ended_at IS NULL OR ended_at >= assigned_at)
);
CREATE UNIQUE INDEX one_active_rider_per_order ON rider_assignments(order_id) WHERE ended_at IS NULL;
CREATE TABLE delivery_proofs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
  assignment_id uuid NOT NULL, rider_id uuid NOT NULL REFERENCES accounts,
  photo_id uuid NOT NULL REFERENCES media_assets, uploaded_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz NOT NULL, note text,
  FOREIGN KEY(assignment_id,order_id,rider_id) REFERENCES rider_assignments(id,order_id,rider_id)
);
CREATE TABLE order_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
  from_status order_status, to_status order_status NOT NULL, changed_by uuid REFERENCES accounts,
  changed_at timestamptz NOT NULL DEFAULT now(), note text,
  CHECK(from_status IS NULL OR from_status <> to_status)
);
CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipient_id uuid NOT NULL REFERENCES accounts,
  order_id uuid REFERENCES orders, stock_alert_id uuid REFERENCES low_stock_alerts,
  event_type text NOT NULL, title text NOT NULL, body text NOT NULL,
  dedupe_key text NOT NULL, read_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(recipient_id,dedupe_key)
);
CREATE TABLE notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), notification_id uuid NOT NULL REFERENCES notifications,
  channel notification_channel NOT NULL, state text NOT NULL DEFAULT 'pending'
    CHECK(state IN ('pending','processing','sent','failed','suppressed')),
  template_key text, attempts integer NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(), locked_until timestamptz,
  provider_message_id text, last_error_code text, sent_at timestamptz,
  UNIQUE(notification_id,channel)
);
CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_id uuid REFERENCES accounts,
  action text NOT NULL, entity_type text NOT NULL, entity_id uuid,
  safe_changes jsonb NOT NULL DEFAULT '{}', request_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Pure eligibility helper; the API must still authenticate, lock the order, charge for
-- the added products and enforce all transactional rules described in the design.
CREATE FUNCTION can_add_items(p_placed_at timestamptz, p_until timestamptz,
  p_status order_status, p_now timestamptz) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT p_status NOT IN ('delivered','cancelled') AND p_now >= p_placed_at AND p_now < p_until
$$;

-- Guard the user's delivery-photo requirement even if an API handler forgets it.
CREATE FUNCTION require_delivery_proof() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.status = 'delivered' AND NOT EXISTS (
   SELECT 1 FROM rockscart.delivery_proofs d
   JOIN rockscart.media_assets m ON m.id=d.photo_id
   JOIN rockscart.rider_assignments a ON a.id=d.assignment_id
   WHERE d.order_id=NEW.id AND m.purpose='delivery_proof'
     AND m.visibility='private' AND m.mime_type LIKE 'image/%'
     AND a.ended_at IS NULL
 ) THEN RAISE EXCEPTION 'Delivery requires a private delivery photo from the active assignment';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER orders_delivery_proof_guard BEFORE INSERT OR UPDATE OF status ON orders
 FOR EACH ROW EXECUTE FUNCTION require_delivery_proof();

CREATE INDEX accounts_created ON accounts(created_at);
CREATE INDEX roles_by_role ON account_roles(role_code,account_id);
CREATE INDEX sessions_by_account ON auth_sessions(account_id,expires_at);
CREATE INDEX otp_by_phone ON otp_challenges(phone_e164,created_at DESC);
CREATE INDEX addresses_by_account ON addresses(account_id);
CREATE INDEX devices_by_account ON device_tokens(account_id);
CREATE INDEX products_by_category ON products(category_id,subcategory_id) WHERE active;
CREATE INDEX products_by_variety ON products(variety_group_id);
CREATE INDEX products_keywords ON products USING gin(keywords);
CREATE INDEX variants_by_product ON product_variants(product_id) WHERE active;
CREATE INDEX orders_by_customer ON orders(customer_id,placed_at DESC);
CREATE INDEX orders_by_status ON orders(status,placed_at);
CREATE INDEX items_by_order ON order_items(order_id);
CREATE INDEX additions_by_order ON order_additions(order_id);
CREATE INDEX movements_by_product ON inventory_movements(product_id,created_at DESC);
CREATE INDEX coupon_usage ON coupon_redemptions(coupon_id,customer_id,state);
CREATE INDEX payments_by_order ON payments(order_id);
CREATE INDEX refunds_by_payment ON refunds(payment_id);
CREATE INDEX assignments_by_rider ON rider_assignments(rider_id,assigned_at DESC) WHERE ended_at IS NULL;
CREATE INDEX proofs_by_order ON delivery_proofs(order_id);
CREATE INDEX history_by_order ON order_status_history(order_id,changed_at);
CREATE INDEX notifications_inbox ON notifications(recipient_id,created_at DESC);
CREATE INDEX outbox_pending ON notification_outbox(next_attempt_at) WHERE state IN ('pending','failed');
CREATE INDEX audit_by_entity ON audit_logs(entity_type,entity_id,created_at DESC);

-- No anonymous or browser access. Provision a dedicated API role later; see docs/security.md.
REVOKE ALL ON ALL TABLES IN SCHEMA rockscart FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA rockscart FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA rockscart FROM PUBLIC;
COMMIT;
