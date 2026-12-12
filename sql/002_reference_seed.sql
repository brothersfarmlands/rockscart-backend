-- Reference configuration only. No real customers, staff credentials or guessed stock.
BEGIN;
SET LOCAL search_path = rockscart, public;
INSERT INTO roles(code,description) VALUES
 ('customer','Flutter customer account'),
 ('super_admin','Full business management through the protected API'),
 ('rider','Assigned delivery orders and delivery-photo upload only');
INSERT INTO categories(slug,name,tagline,sort_order) VALUES
 ('vegetables','Vegetables','Farm-picked every morning',0),
 ('fruits','Fruits','Sweet, juicy & seasonal',1),
 ('pulses','Pulses & Oils','Everyday Nutrition, Naturally Pure',2),
 ('rice','Rice','Aromatic basmati for every meal',3);
INSERT INTO subcategories(category_id,slug,name,sort_order)
 SELECT c.id,s.slug,s.name,s.position FROM categories c JOIN (VALUES
 ('vegetables','seasonal','Seasonal Vegetables',0),
 ('vegetables','daily','Daily Essentials',1),
 ('vegetables','leafy','Leafy & Herbs',2),
 ('vegetables','gourds','Gourds & Pumpkin',3),
 ('vegetables','beans','Beans & Sprouts',4),
 ('vegetables','exotic','Premium & Exotic',5),
 ('fruits','seasonal','Seasonal Fruits',0),
 ('fruits','daily','Daily Fruits',1),
 ('fruits','citrus','Citrus',2),
 ('fruits','berries','Grapes & Berries',3),
 ('fruits','exotic','Premium & Exotic',4),
 ('pulses','dals','Dals',0),('pulses','whole','Whole Pulses',1),
 ('pulses','oils','Edible Oils',2),('rice','basmati','Basmati Rice',0)
 ) AS s(category,slug,name,position) ON s.category=c.slug;
INSERT INTO pricing_policies(effective_from,delivery_fee_paise,free_delivery_min_paise,add_items_window_minutes)
 VALUES ('2026-12-11T00:00:00Z',2500,19900,30);
-- Flat values are paise; percentage values are integer percentages.
INSERT INTO coupons(code,title,description,kind,value,min_order_paise,max_discount_paise,first_order_only) VALUES
 ('FRESH50','₹50 off','On orders above ₹299','flat',5000,29900,NULL,false),
 ('ROCKS10','10% off up to ₹75','On orders above ₹149','percent',10,14900,7500,false),
 ('FIRST100','₹100 off first order','On orders above ₹499','flat',10000,49900,NULL,true);
COMMIT;
