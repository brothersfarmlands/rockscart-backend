-- RocksCart: packer portal, rider acceptance, admin alerts, extra charges, refund deductions,
-- delivery areas by sector and society, and short order numbers, version 1.
-- Existing staff accounts, their passwords and their past orders are not touched.
BEGIN;
SET LOCAL search_path = rockscart, public;

-- ---------- packers ----------
ALTER TABLE roles DROP CONSTRAINT roles_code_check;
ALTER TABLE roles ADD CONSTRAINT roles_code_check CHECK (code IN ('customer','super_admin','rider','packer'));
INSERT INTO roles(code,description) VALUES ('packer','Packs paid orders and chooses the rider; never sees prices');

-- ---------- riders accept an order; the 10-minute timer runs until they do ----------
ALTER TABLE rider_assignments ADD COLUMN accepted_at timestamptz;
UPDATE rider_assignments SET accepted_at = assigned_at;

CREATE TABLE order_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
  kind text NOT NULL CHECK (kind IN ('item_unavailable','no_rider')),
  order_item_id uuid REFERENCES order_items, message text NOT NULL,
  raised_by uuid REFERENCES accounts, -- empty when the timer raised it
  created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz, resolved_by uuid REFERENCES accounts,
  CHECK ((kind = 'item_unavailable') = (order_item_id IS NOT NULL))
);
CREATE UNIQUE INDEX one_open_item_alert ON order_alerts(order_item_id) WHERE resolved_at IS NULL AND kind = 'item_unavailable';
CREATE UNIQUE INDEX one_open_rider_alert ON order_alerts(order_id) WHERE resolved_at IS NULL AND kind = 'no_rider';
CREATE INDEX alerts_open ON order_alerts(created_at DESC) WHERE resolved_at IS NULL;

-- Messages to the shop's own alert number, which is not a customer account.
ALTER TABLE notification_outbox ADD COLUMN to_phone text;
INSERT INTO app_settings(key,value) VALUES
 ('admin_alerts','{"whatsapp":null}'),
 ('refund_deductions','[{"name":"Travelling charge","amountPaise":0},{"name":"Managing charge","amountPaise":0}]'),
 ('delivery_terms','""');

-- ---------- customers live now ----------
ALTER TABLE accounts ADD COLUMN last_seen_at timestamptz;
CREATE INDEX accounts_last_seen ON accounts(last_seen_at) WHERE last_seen_at IS NOT NULL;

-- ---------- handling fee and other named charges ----------
ALTER TABLE pricing_policies
  ADD COLUMN handling_fee_paise bigint NOT NULL DEFAULT 0 CHECK (handling_fee_paise >= 0),
  ADD COLUMN extra_charges jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(extra_charges) = 'array');
ALTER TABLE orders
  ADD COLUMN charges jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(charges) = 'array'),
  ADD COLUMN charges_paise bigint NOT NULL DEFAULT 0 CHECK (charges_paise >= 0),
  -- What the Super Admin kept back from the refund when cancelling.
  ADD COLUMN refund_deductions jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(refund_deductions) = 'array');
DO $$ DECLARE c text; BEGIN
  SELECT conname INTO STRICT c FROM pg_constraint
   WHERE conrelid = 'rockscart.orders'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%total\_paise = %';
  EXECUTE format('ALTER TABLE rockscart.orders DROP CONSTRAINT %I', c);
END $$;
ALTER TABLE orders ADD CONSTRAINT orders_total_adds_up CHECK (total_paise = subtotal_paise+delivery_fee_paise+charges_paise-discount_paise);

-- One refund request at a time, so two clicks can never send the money twice.
ALTER TABLE refunds ADD COLUMN sending_until timestamptz;

-- ---------- items are added only before packing starts, because the packer works from a fixed list ----------
CREATE OR REPLACE FUNCTION can_add_items(p_placed_at timestamptz, p_until timestamptz,
  p_status order_status, p_now timestamptz) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT p_status = 'placed' AND p_now >= p_placed_at AND p_now < p_until
$$;

-- ---------- delivery areas ----------
CREATE TABLE delivery_sectors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL UNIQUE,
  sort_order integer NOT NULL DEFAULT 0, active boolean NOT NULL DEFAULT true
);
CREATE TABLE delivery_societies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sector_id uuid NOT NULL REFERENCES delivery_sectors,
  name text NOT NULL, active boolean NOT NULL DEFAULT true, UNIQUE(sector_id,name)
);
ALTER TABLE addresses ADD COLUMN society_id uuid REFERENCES delivery_societies;
ALTER TABLE addresses ALTER COLUMN pincode DROP NOT NULL;
ALTER TABLE customer_preferences ADD COLUMN society_id uuid REFERENCES delivery_societies;
-- First draft for Nehar Par (Greater Faridabad); the Super Admin corrects it under Delivery areas.
WITH area(sector, names) AS (VALUES
 (75,'Green Power Residency|Anushree Apartments|BPTP Park Elite Floors|BPTP The Resort|Terra Lavinium|Palm Residency|Adore Happy Homes Pride'),
 (76,'BPTP Park Floors II|Housing Board Colony|Lord Krishna Residency|BPTP The Next Door'),
 (77,'KLJ Platinum Heights|KLJ Greens|KLJ Platinum Floors|BPTP Parklands Pride|Jal Vihar|KLJ Platinum Plus|KLJ EWS Flats|BPTP Park Floors|BPTP Park Elite Floors'),
 (78,'Omaxe New Heights|Redwood Residency|Conscient Habitat 78|Omaxe Spa Village|Zion Stonecrop'),
 (79,'Omaxe Royal Residency'),
 (80,'Suburbian Floors (California Country)|Ansal Crown Heights|BPTP Discovery Park'),
 (81,'BPTP Park 81|Puri Aanand Vilas|Housing Board Flats|EWS Apartment|Puri VIP Floors|BPTP District 1'),
 (82,'Puri Pranayam|SPR Imperial Estate|Auric City Homes|BPTP Park Grandeura|Floridaa|Roop Enclave|BPTP Park Elite Floors|SPR Imperial Signature'),
 (83,'Godrej Retreat|BPTP Elite Floors|VIP City'),
 (84,'Housing Board Society|BPTP Park Elite Premium|BPTP District 5|Amolik Park View|Puri Pratham|BPTP District 2'),
 (85,'Adore Happy Homes Grand|Darshanam|BPTP Park Central|BPTP Park Elite Floors|BPTP District 3|Amolik Sankalp|Golden Age Homes|S3 Green Avenue'),
 (86,'Amolik Residency|BPTP Princess Park|Omaxe Heights|Summer Palms|Adore Happy Homes|Radhe Vatika|Sai Vihar|Ozone Park|Omaxe Happy Homes|Adore Happy Homes Exclusive|Samar Palms'),
 (87,'SRS Pearl Floors|Vashisht Heights|Balaji Royal Residency|SRS Royal Hills|SRS Pearl Heights|SRS Hightech Affordable Homes|Sai Park Apartments'),
 (88,'RPS Savana|RPS Auria|Amolik Heights|Emerald Heights|Kunjean Heights|BPTP Villas|Amrit Homes|Anmol Housing|Shivalaya|RPS Palms|RPS City|SRS Residency|TDI The Grand Retreat|BPTP Elite Plots'),
 (89,'Puri Amanvilas|Puri Kohinoor|TDI The Retreat|Honour Homes|Adore Samriddhi|Shri Krishna Homes|BPTP Villas|Piyush Heights|Ferrous City|Puri Lavender Floors|Puri Luxuria Floors|Zion Stonecrop II')
), s AS (
 INSERT INTO delivery_sectors(name, sort_order) SELECT 'Sector ' || sector, sector FROM area RETURNING id, sort_order
)
INSERT INTO delivery_societies(sector_id, name)
 SELECT s.id, n FROM area JOIN s ON s.sort_order = area.sector CROSS JOIN LATERAL unnest(string_to_array(area.names, '|')) AS n;

-- ---------- short order numbers: RC10001 becomes 101 ----------
UPDATE notifications n SET title = replace(n.title, 'RC' || o.order_number, (o.order_number - 9900)::text)
  FROM orders o WHERE o.id = n.order_id;
ALTER TABLE orders ALTER COLUMN order_number SET GENERATED BY DEFAULT;
UPDATE orders SET order_number = -order_number;              -- two steps, so an old and a new number never meet
UPDATE orders SET order_number = -order_number - 9900;
ALTER TABLE orders ALTER COLUMN order_number SET GENERATED ALWAYS;
SELECT setval(pg_get_serial_sequence('rockscart.orders','order_number'), GREATEST(100, (SELECT COALESCE(max(order_number), 0) FROM orders)));

-- ---------- ready-made chat answers that described the old rules ----------
UPDATE chatbot_rules SET updated_at = now(), action_key = 'help',
  reply_template = 'To cancel an order, please contact our support team. They will tell you the refund amount; travelling and managing charges may be deducted.'
 WHERE topic = 'cancel';
UPDATE chatbot_rules SET updated_at = now(),
  reply_template = 'All orders are prepaid. Pay safely online with UPI or card at checkout. We do not take cash on delivery.'
 WHERE topic = 'payments';
UPDATE chatbot_rules SET updated_at = now(),
  reply_template = 'We deliver to selected sectors and societies. Choose yours when you add an address. To change it after ordering, contact support before the order is packed.'
 WHERE topic = 'address';
UPDATE chatbot_rules SET updated_at = now(),
  reply_template = replace(reply_template, 'Add items within {add_items_minutes} minutes of ordering at no extra fee.', 'Add items within {add_items_minutes} minutes of ordering, before it is packed, at no extra delivery fee.')
 WHERE topic = 'delivery';
COMMIT;
