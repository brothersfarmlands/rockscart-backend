-- RocksCart API support, version 1. Small additions the API needs on top of the reviewed design.
BEGIN;
SET LOCAL search_path = rockscart, public;

-- Business settings the Super Admin can change without a release (popular searches, support contacts).
CREATE TABLE app_settings (
  key text PRIMARY KEY, value jsonb NOT NULL,
  updated_by uuid REFERENCES accounts, updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO app_settings(key,value) VALUES
 ('popular_searches','["Tomato","Onion","Mango","Toor Dal","Banana","Rajma"]'),
 ('support','{"hours":"7 am – 11 pm","phone":null,"email":null}');

-- Fields the app screens already show.
ALTER TABLE products ADD COLUMN rating numeric(2,1) NOT NULL DEFAULT 0 CHECK (rating BETWEEN 0 AND 5);
ALTER TABLE products ADD COLUMN sort_order integer NOT NULL DEFAULT 0;
ALTER TABLE categories ADD COLUMN tone text NOT NULL DEFAULT 'brand' CHECK (tone IN ('brand','sun','leaf'));

-- Staff sign-in lockout after repeated wrong passwords.
ALTER TABLE accounts ADD COLUMN failed_logins integer NOT NULL DEFAULT 0 CHECK (failed_logins >= 0);
ALTER TABLE accounts ADD COLUMN locked_until timestamptz;

-- Customer-facing order numbers start at RC10001.
ALTER TABLE orders ALTER COLUMN order_number RESTART WITH 10001;

-- Ready-made chat answers. Placeholders: {delivery_fee} {free_delivery_min} {add_items_minutes} {coupons} {support_hours}.
INSERT INTO chatbot_rules(topic,match_terms,reply_template,action_key,priority) VALUES
 ('support','{agent,human,support,call,executive,person,complain}','Our support team is available {support_hours}. You can call or email them from Help & Support.','help',100),
 ('refund','{refund,return,replace,damage,rotten,spoil,stale,bad,missing,wrong}','Sorry about that! Report the item within 24 hours from My Orders and we''ll refund or replace it – no questions asked.','orders',90),
 ('cancel','{cancel}','You can cancel an order before it is out for delivery. Open the order from My Orders, or contact support right away.','orders',80),
 ('order_status','{order,track,status,where,arriv,reach}','You have no orders yet. Once you place one, you can track it live here.','order_status',70),
 ('offers','{coupon,offer,discount,deal,promo,code,cashback,sale}','Offers running right now:\n{coupons}\nApply a code in your cart.','deals',60),
 ('delivery','{deliver,shipping,charge,fee,minimum,fast,time,late,slot}','Delivery is FREE on orders above {free_delivery_min}; below that a {delivery_fee} fee applies. There is no minimum order. Forgot something? Add items within {add_items_minutes} minutes of ordering at no extra fee.','deals',50),
 ('payments','{pay,upi,card,cod,cash,wallet}','You can pay with the options shown at checkout, including Cash on Delivery.','payments',40),
 ('address','{address,location,pincode,area}','You can add or change your delivery address any time. To change it after ordering, contact support before the order is packed.','addresses',30),
 ('notifications','{whatsapp,notification,alert,sms}','You can choose order updates and offers on WhatsApp, and other alerts, in Notification Preferences.','notifications',20),
 ('greeting','{hi,hello,hey,namaste,hii,good}','Hello! How can I help you today? You can ask about your order, delivery, offers or a product.',NULL,-10),
 ('thanks','{thank,thanks,ok,okay,great,bye}','Happy to help! Enjoy your fresh groceries.',NULL,-20);
COMMIT;
