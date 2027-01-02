# RocksCart API v1 – reference

Base URL: `https://<your-server>/v1`. JSON in, JSON out (`content-type: application/json`), except the two photo/file uploads (`multipart/form-data`).

## Conventions

- **Money is in paise** (integer). ₹25 = `2500`. Field names end in `Paise`.
- **Times** are ISO-8601 UTC strings. **Ids** are UUIDs. An order also has a display `number` such as `RC10001`.
- **Signed-in calls** send `Authorization: Bearer <accessToken>`. Access tokens last 15 minutes; use `POST /auth/refresh` to get a new pair. Each refresh token works once.
- **Unknown fields are rejected** (`400 invalid_input`), so a typo never passes silently.
- **Idempotency:** `POST /orders`, `POST /orders/:id/additions` and `POST /admin/inventory/:id/adjust` need an `Idempotency-Key` header (8–100 characters; generate a UUID per attempt and reuse it on retry). The same key returns the first result and never creates a second order.
- **Errors** always look like this; switch on `code`, show `message`:

```json
{ "error": { "code": "insufficient_stock", "message": "Some items are no longer available in that quantity.",
             "details": { "items": [{ "variantId": "…", "productName": "Tomato (Hybrid)", "maxQuantity": 2 }] } } }
```

| Status | Typical `code` |
|---|---|
| 400 | `invalid_input`, `invalid_phone`, `otp_invalid`, `coupon_invalid`, `coupon_min_order`, `coupon_first_order_only`, `coupon_used`, `coupon_exhausted`, `coupon_not_allowed`, `address_invalid`, `payment_method_unavailable`, `quantity_too_high`, `idempotency_key_required`, `photo_required`, `file_invalid` |
| 401 | `unauthorized` – sign in again (token missing, expired, signed out, or account blocked) |
| 403 | `forbidden` – signed in, but this role may not do this |
| 404 | `not_found` – also returned for things that belong to someone else |
| 409 | `insufficient_stock`, `items_unavailable`, `add_items_closed`, `cannot_cancel`, `invalid_status`, `rider_required`, `stock_reserved`, `…_exists`, `…_in_use`, `last_variant` |
| 413 | `file_too_large` |
| 429 | `otp_wait` (`details.retryAfterSeconds`), `otp_limit`, `otp_locked`, `account_locked` |
| 500 | `server_error` – details are only in the server log |

## 1. Sign-in

| Call | Body | Notes |
|---|---|---|
| `POST /auth/otp/request` | `{ phone }` | 10-digit Indian number or `+91…`. Returns `{ sent, expiresInSeconds, resendInSeconds }` (+ `devCode` in development only). One code per 30 s, 5 per hour per number. |
| `POST /auth/otp/verify` | `{ phone, code, whatsappOptIn? }` | Creates the customer on first login. `whatsappOptIn` is the login-screen checkbox; `true` records consent. Returns `{ accessToken, refreshToken, expiresInSeconds, profile }`. 5 wrong tries lock that code. |
| `POST /auth/staff/login` | `{ email, password, portal? }` | Super Admin, packer and rider. `portal` is `admin`, `packer` or `rider`: the website that is asking. `403 wrong_portal` (`details.portal` = where this login belongs) when it does not match. 5 wrong passwords lock the account for 15 minutes. Same response shape. |
| `POST /auth/refresh` | `{ refreshToken }` | New token pair; the old refresh token stops working. |
| `POST /auth/logout` | – | Ends this session immediately (204). |

`profile` = `{ id, phone, email, name, roles }` where roles are `customer`, `super_admin`, `packer`, `rider`. Staff phone numbers cannot sign in with an SMS code.

## 2. Public catalogue (no sign-in)

| Call | Returns |
|---|---|
| `GET /health` | `{ status: "ok" }` |
| `GET /config` | `{ currency, deliveryFeePaise, freeDeliveryMinPaise, addItemsWindowMinutes, maxQuantityPerItem, handlingFeePaise, extraCharges: [{ name, amountPaise }], deliveryTerms, paymentMethods, popularSearches, support }` – load at app start; never hard-code these. |
| `GET /delivery-areas` | `[{ id, name, societies: [{ id, name }] }]` – the sectors and societies we deliver to. Anything else is "not in your area yet"; the pincode decides nothing |
| `GET /categories` | `[{ slug, name, tagline, tone, image, banner, subcategories: [{ slug, name, productCount }] }]` |
| `GET /products?category=&sub=&tag=&ids=&q=&limit=&offset=` | `{ total, items: [Product] }`. `q` is the bilingual search (English, Hindi name, keywords), ranked like the app. `ids` = comma list of ids or slugs. `tag` = `bestseller`, `fresh`, `recommended`… |
| `GET /products/:idOrSlug` | `Product` + `varieties: { name, products }` ("More types of Tomato") + `related` ("You may also like") |
| `GET /banners?placement=home\|deals` | `[{ id, label, title, subtitle, cta, tone, category, image, video }]` – `video` is null for picture slides |
| `GET /coupons` | `[{ code, title, description, kind, value, minOrderPaise, maxDiscountPaise, firstOrderOnly }]` – `value` is paise for `flat`, a percentage for `percent` |
| `GET /pages/:slug` | `{ slug, title, body, updatedAt }` – about, privacy… (404 until the admin publishes one) |
| `POST /chat` | `{ message }` → `{ text, links: [{ label, screen, orderId? }], products }`. Send the token when signed in so "where is my order" can answer. |

```json
// Product
{ "id": "2d73…", "slug": "tomato", "name": "Tomato (Hybrid)", "localName": "Tamatar", "category": "vegetables", "subcategory": "daily",
  "image": "https://…/media/seed/products/tomato.webp", "images": ["…"], "origin": "Nashik, Maharashtra", "shelfLife": "4–5 days",
  "description": "…", "tags": ["bestseller", "fresh"], "rating": 4.6, "inStock": true,
  "variants": [{ "id": "ba22…", "label": "250 g", "pricePaise": 1100, "mrpPaise": 1300, "maxQuantity": 50, "stockUsage": 250 }],
  "available": 35000,
  "varietyGroup": "Tomato", "keywords": [] }
```

`maxQuantity` is how many of that pack can be added right now (0 = out of stock). Pack sizes of one product share its stock: `available` is what is left (g, ml or pieces, capped at the most one order can take) and each pack takes its `stockUsage`, so all packs of a product in the cart together may not need more than `available`.

## 3. Customer account (`customer` role unless noted)

| Call | Body / returns |
|---|---|
| `GET /me`, `PATCH /me` | Any signed-in account. Patch `{ name?, email? }` → profile. An email changed this way is not verified (`emailVerified: false`) and cannot be used to order; use `PUT /me/email`. `409 email_is_sign_in` when the account has no mobile number yet: the email is its only sign-in |
| `POST /me/email/code` | Customer. `{ email }` → `{ sent, expiresInSeconds, resendInSeconds, devCode? }`. Emails a code; `devCode` only while no email provider is set and `OTP_EXPOSE_DEV_CODE=true`. `429 otp_wait`, `429 otp_limit`, `502 otp_send_failed`, `503 email_not_set_up` |
| `PUT /me/email` | Customer. `{ email, code }` → profile with `emailVerified: true`. `400 otp_invalid`, `429 otp_locked`, `409 email_taken` |
| `GET /me/preferences`, `PATCH /me/preferences` | `{ theme, orderUpdates, offers, newProducts, promotions, whatsappOptIn, societyId }` (all optional on patch). `societyId` is the area picked after sign-in |
| `PUT /me/area-request` | `{ sector, society, city }` – where a customer outside our delivery areas lives. One per customer; sending it again replaces it. The preferences return it as `areaRequest` (or null). The Super Admin gets an `area_request` notification |
| `GET /me/addresses` | `[Address]`, default first |
| `POST /me/addresses`, `PUT /me/addresses/:id` | `{ label: Home\|Work\|Other, recipientName, phone, house, societyId, landmark?, pincode?, latitude?, longitude?, isDefault? }` – `street`, `city` and `state` follow from the society and are returned with `society`, `sector` and `canDeliver`. `400 area_required`, `400 area_unavailable`. The first address is always the default |
| `DELETE /me/addresses/:id` | 204; another address becomes the default |
| `GET /me/wishlist` | `[Product]` |
| `PUT /me/wishlist/:productId`, `DELETE /me/wishlist/:productId` | 204 |
| `GET /me/notifications?limit=&offset=` | Any account. `{ unread, items: [{ id, event, title, body, orderId, read, createdAt, sentOnWhatsapp }] }`. `event`: `order_placed`, `out_for_delivery`, `delivered`, `order_cancelled` (riders: `order_assigned`, `order_unassigned`; Super Admin: `low_stock`, `area_request`). Open `orderId` for "View order details". |
| `POST /me/notifications/read` | `{ ids? }` – omit `ids` to mark all read (204) |
| `PUT /me/devices` | Any account. `{ token, platform: android\|ios }` – the phone's push token, after login (204) |
| `POST /me/live` | 204. The open app and shop call it once a minute; it feeds "Customers live now" |
| `POST /me/devices/remove` | `{ token }` – on sign-out (204) |

## 4. Orders (`customer` role)

| Call | Body | Notes |
|---|---|---|
| `POST /orders/quote` | `{ items: [{ variantId, quantity }], couponCode?, addToOrderId? }` | Bill preview for the cart: `{ subtotalPaise, mrpTotalPaise, productSavingsPaise, deliveryFeePaise, charges, discountPaise, totalPaise, itemCount, couponCode }`. With `addToOrderId` the delivery fee and other charges are 0 and coupons are refused. Fails with the same errors checkout would. |
| `POST /orders` + `Idempotency-Key` | `{ items, addressId, paymentMethod: upi\|card, couponCode? }` | 201 → `Order`, to be paid through Razorpay (`docs/payments.md`). There is no Cash on Delivery. Needs a phone number and an email on the account (`phone_required`, `email_required`) and an address in a listed society. Stock is reserved in the same step; if anything is short nothing is created. |
| `GET /orders?status=&limit=&offset=` | – | `[Order]`, newest first |
| `GET /orders/:id` | – | `Order` (404 for anyone else's) |
| `POST /orders/:id/additions` + `Idempotency-Key` | `{ items, paymentMethod }` | "Forgot to add something?" – only while `canAddItems` is true; no delivery fee, no coupon. 201 → `Order` with `pendingAddition { id, amountPaise }`; the items join the order once paid. `409 add_items_closed` after the window. |
| `POST /orders/:id/cancel` | – | Always 403: only the Super Admin cancels, customers contact support. |

```json
// Order (customer view)
{ "id": "…", "number": "101", "status": "placed",            // placed | packed | out_for_delivery | delivered | cancelled
  "placedAt": "…", "deliveredAt": null, "cancelledAt": null,
  "addItemsUntil": "…", "canAddItems": true,                      // drive the countdown from addItemsUntil
  "address": { "label": "Home", "recipientName": "…", "phone": "+91…", "house": "…", "street": "…", "city": "…", "state": "…", "pincode": "…" },
  "items": [{ "id": "…", "productId": "…", "productSlug": "tomato", "variantId": "…", "name": "Tomato (Hybrid)", "variantLabel": "1 kg",
              "unitPricePaise": 3800, "unitMrpPaise": 4800, "quantity": 1, "addedLater": false, "image": "…" }],
  "bill": { "subtotalPaise": 3800, "deliveryFeePaise": 2500, "charges": [], "discountPaise": 0, "totalPaise": 6300, "couponCode": null },
  "refund": null,                                                 // { paidPaise, deductions: [{ name, amountPaise }], amountPaise, status: pending | sent }
  "pendingAddition": null,
  "payments": [{ "method": "upi", "status": "paid", "amountPaise": 6300, "forAddedItems": false }],
  "timeline": [{ "status": "placed", "at": "…" }],
  "rider": null }                                                 // { name, phone } once out for delivery
```

## 5. Packer and rider portals – phone browser

Neither portal receives any amount of money. Orders whose payment has not arrived do not exist for them.

### Packer (`packer` role)

| Call | Notes |
|---|---|
| `GET /packer/orders?status=placed\|packed\|out_for_delivery\|delivered\|cancelled`, `GET /packer/orders/:id` | `{ id, number, status, placedAt, address (without phone), items, rider: { id, name, phone, assignedAt, acceptedAt, acceptBy } \| null, alerts }` |
| `GET /packer/riders` | Active riders with `activeOrders` |
| `POST /packer/orders/:id/pack` | `409 customer_adding` for up to 5 minutes while the customer is paying for added items |
| `POST /packer/orders/:id/assign { riderId }` | Only once the order is packed (`not_packed`). Starts the rider's 10 minutes (`acceptBy`) |
| `POST /packer/orders/:id/remove-rider` | Takes the order back from its rider, even after accepting, until it is out for delivery (`already_out`). `rider` is `null` again and anyone can be chosen |
| `POST /packer/orders/:id/items/:itemId/unavailable` | Alerts the Super Admin. Returns `{ message, sentOnWhatsapp, whatsappUrl }`; open `whatsappUrl` when it is not null |
| `POST /packer/orders/:id/no-rider` | "No one is taking this order", after the 10 minutes (`409 too_early` before). Same answer |

The server also raises the "no rider" alert by itself when the 10 minutes are over.

### Rider (`rider` role)

| Call | Notes |
|---|---|
| `GET /rider/orders?status=active\|delivered` | Only orders currently assigned to this rider |
| `GET /rider/orders/:id` | `{ id, number, status, placedAt, address, items, assignedAt, acceptedAt, acceptBy, hasDeliveryPhoto }` |
| `POST /rider/orders/:id/accept` | Stops the 10-minute timer |
| `POST /rider/orders/:id/start` | Marks it out for delivery, once packed and accepted (`not_packed`, `accept_first`). Only the rider can do this; the customer is told in the app, by push and on WhatsApp (if agreed) |
| `POST /rider/orders/:id/deliver` | `multipart/form-data`: `photo` (JPG/PNG/WebP up to 8 MB, checked by content) and optional `note`. Without a real photo the order stays undelivered. Tells the customer. |
| `GET /rider/orders/:id/delivery-photo` | The picture bytes, for the delivering rider only |

In a web page use `<input type="file" accept="image/*" capture="environment">` to open the phone camera.

## 6. Super Admin (`super_admin` role)

**Orders:** `GET /admin/summary` · `GET /admin/orders?status=` · `GET /admin/orders/:id` (customer view + `customer`, `assignment`, `alerts`, `riderId`, `hasDeliveryPhoto`) · `POST /admin/orders/:id/assign { riderId }` · `POST …/pack` · `POST …/deliver` (multipart `photo`, same rule as riders) · `POST …/cancel { note?, deductions?: [{ name, amountPaise }] }` (refunds what was paid less the deductions, through Razorpay) · `GET …/delivery-photo` (picture bytes) · `GET /admin/order-alerts` (open ones) · `POST /admin/order-alerts/:id/resolve`.

**People:** `GET /admin/staff` → each person with `packed: { today, month, total, reachedCustomer }`, `delivered: { today, month, total }`, `activeOrders` · `GET /admin/staff/:id` (the same plus their last 50 `orders`) · `POST /admin/riders { name, email, phone?, password }` · `POST /admin/packers` (same body; password 10+ characters) · `PATCH /admin/accounts/:id { active?, password?, name? }` (blocking or a new password signs the account out everywhere) · `GET /admin/customers?q=`.

**Stock:** `GET /admin/inventory?low=true` → `{ productId, name, unit, onHand, reserved, available, lowStockLimit, isLowStock, image }` (`image`: the first product picture or `null`, also in stock alerts and the product list) · `POST /admin/inventory/:productId/adjust { delta, reason }` + `Idempotency-Key` (positive = restock, negative = correction, in the product's unit) · `GET /admin/stock-alerts?open=true|false` · `POST /admin/stock-alerts/:id/acknowledge`. A low-stock alert also lands in `GET /me/notifications` for every Super Admin (`event: low_stock`).

**Catalogue:** `POST /admin/media` (multipart `file` + `purpose: product|category|banner|brand`; pictures ≤ 5 MB, MP4 ≤ 40 MB for banners) → `{ id, url }` · `GET /admin/products?q=` · `POST /admin/products` · `PATCH /admin/products/:id { name?, localName?, description?, origin?, shelfLife?, keywords?, tags?, rating?, active?, lowStockLimit?, sortOrder?, imageIds? }` · `POST /admin/products/:id/variants` · `PATCH /admin/variants/:id { label?, pricePaise?, mrpPaise?, active?, sortOrder? }`.

```json
// POST /admin/products
{ "slug": "dragon-fruit", "name": "Dragon Fruit", "localName": "Kamalam", "categorySlug": "fruits", "subcategorySlug": "exotic",
  "stockUnit": "piece", "lowStockLimit": 12, "openingStock": 60, "imageIds": ["<id from /admin/media>"], "varietyGroup": null,
  "variants": [{ "label": "1 pc", "stockUsage": 1, "pricePaise": 9900, "mrpPaise": 12000 }, { "label": "2 pcs", "stockUsage": 2, "pricePaise": 18900, "mrpPaise": 24000 }] }
```

**Offers and terms:** `GET/POST /admin/coupons`, `PATCH /admin/coupons/:id` (`{ code, title, description, kind, value, minOrderPaise, maxDiscountPaise?, firstOrderOnly, perCustomerLimit?, totalLimit?, startsAt?, endsAt?, active }`) · `GET/POST /admin/banners`, `PATCH /admin/banners/:id` (`{ label, title, subtitle, cta, imageId, videoId?, categorySlug?, placement: home|deals|both, tone: brand|sun|leaf, sortOrder, active, startsAt?, endsAt? }`) · `GET /admin/pricing`, `POST /admin/pricing { deliveryFeePaise, freeDeliveryMinPaise, addItemsWindowMinutes, handlingFeePaise?, extraCharges?: [{ name, amountPaise }] }` – new terms apply to new orders only.

**Delivery areas:** `GET /admin/delivery-areas` (switched-off ones too) · `POST …/sectors { name }` · `PATCH …/sectors/:id { name?, sortOrder?, active? }` · `POST …/sectors/:id/societies { name }` · `PATCH …/societies/:id { name?, active? }`. `409 name_exists`.

**Customers outside our areas:** `GET /admin/delivery-areas/requests?done=false&limit=&offset=` → `{ places: [{ sector, city, customers }], items: [{ id, customerId, name, phone, email, sector, society, city, requestedAt, doneAt }] }` · `PATCH …/requests/:id { done }`.

**Content and money:** `PUT /admin/settings/popular_searches { value: [..] }` · `PUT /admin/settings/support { value: { hours, phone, email } }` · `PUT /admin/pages/:slug { title, body, published }` · `PUT /admin/settings/admin_alerts { value: { whatsapp: "98…" | null } }` · `PUT /admin/settings/refund_deductions { value: [{ name, amountPaise }] }` · `PUT /admin/settings/delivery_terms { value: "…" }` · `GET /admin/refunds` · `POST /admin/refunds/:id/send` (again through Razorpay, when `canSend`) · `POST /admin/refunds/:id/settle` (paid outside Razorpay).

### Managing everything from the portal (added in v1.1)

`DELETE` calls answer `204` with no body. Anything an order already points to is never deleted: the call answers `409` with an `…_in_use` code and the portal should offer "switch off" instead (`PATCH … { active: false }`).

**Categories and sub-categories**

| Call | Notes |
|---|---|
| `GET /admin/categories` | Every category, switched-off ones included: `{ id, slug, name, tagline, tone, sortOrder, active, imageId, bannerId, image, banner, productCount, subcategories: [{ id, slug, name, sortOrder, active, productCount }] }` |
| `POST /admin/categories` | `{ slug, name, tagline?, tone?: brand\|sun\|leaf, imageId?, bannerId?, sortOrder?, active? }` – pictures come from `POST /admin/media` with `purpose: category`. `409 category_exists` |
| `PATCH /admin/categories/:id` | Any of the fields above except `slug`. `active: false` hides the category and all its products from customers and blocks new orders for them |
| `DELETE /admin/categories/:id` | Only when it has no products (`409 category_in_use`); its empty sub-categories go with it |
| `POST /admin/categories/:id/subcategories` | `{ slug, name, sortOrder?, active? }`. `409 subcategory_exists` |
| `PATCH /admin/subcategories/:id` | `{ name?, sortOrder?, active? }` |
| `DELETE /admin/subcategories/:id` | Only when it has no products (`409 subcategory_in_use`) |

**Products**

| Call | Notes |
|---|---|
| `GET /admin/products/:id` | Everything for the edit screen: all text fields, `category`, `subcategory`, `varietyGroup`, `images: [{ id, url }]`, every pack size (switched-off too), `stock: { onHand, reserved, available, isLowStock }`, `everOrdered` |
| `PATCH /admin/products/:id` | Now also accepts `categorySlug` + `subcategorySlug` (send both to move the product) and `varietyGroup` (a group name, or `null` to take it out) |
| `DELETE /admin/products/:id` | Removes a product that was never ordered, with its pack sizes, pictures links and stock records. `409 product_in_use` once any order contains it |
| `DELETE /admin/variants/:id` | Removes a pack size. `409 variant_in_use` if it was ordered, `409 last_variant` if it is the only one |
| `GET /admin/media?purpose=&limit=&offset=` | Pictures and videos already uploaded: `{ id, url, mimeType, purpose, bytes, createdAt }`. Delivery photos are never listed |

**"More types of…" groups**

| Call | Notes |
|---|---|
| `GET /admin/variety-groups` | `[{ id, name, products: [{ id, slug, name, active }] }]` |
| `POST /admin/variety-groups` | `{ name, productIds? }`. `409 variety_group_exists` |
| `PATCH /admin/variety-groups/:id` | `{ name?, productIds? }` – `productIds`, when sent, becomes the complete member list |
| `DELETE /admin/variety-groups/:id` | The products stay; they just stop showing the row |

**Offers:** `DELETE /admin/coupons/:id` (`409 coupon_in_use` once a customer has used it) · `DELETE /admin/banners/:id`.

**Chat answers**

| Call | Notes |
|---|---|
| `GET /admin/chatbot-rules` | `{ placeholders, actions, rules: [{ id, topic, matchTerms, reply, action, priority, active, updatedAt }] }` |
| `POST /admin/chatbot-rules` | `{ topic, matchTerms: ["deliver","charge"], reply, action?, priority?, active? }`. `409 chat_rule_exists` |
| `PATCH /admin/chatbot-rules/:id` | Any of the fields above |
| `DELETE /admin/chatbot-rules/:id` | |

- `matchTerms` are compared with the start of each word the customer types, so `deliver` also catches "delivery".
- `reply` may contain `{delivery_fee}` `{free_delivery_min}` `{add_items_minutes}` `{coupons}` `{support_hours}`; any other `{…}` is refused, so a typo never reaches customers.
- `action` adds a button to a screen: `help`, `orders`, `deals`, `payments`, `addresses`, `notifications`; `order_status` answers with the customer's latest order.
- Higher `priority` is checked first. A priority below zero is small talk, used only when no product matches the message either.
- Changes apply to the very next message; try them with `POST /chat`.

**Pages and settings:** `GET /admin/pages` (drafts included: `{ slug, title, published, updatedAt, updatedBy }`) · `GET /admin/pages/:slug` · `DELETE /admin/pages/:slug` · `GET /admin/settings` → `{ popular_searches: { value, updatedAt }, support: { … } }`.

**Customers:** `GET /admin/customers/:id` → profile, `whatsappOptIn`, `orderCount`, `deliveredSpendPaise`, `addresses`, `recentOrders` (latest 20). Block or unblock with `PATCH /admin/accounts/:id { active }`.

**History of changes:** `GET /admin/audit-log?entityType=&entityId=&actorId=&from=&to=&limit=&offset=` → `{ total, items: [{ id, action, entityType, entityId, changes, createdAt, actor: { id, name } }] }`, newest first. `from`/`to` are `YYYY-MM-DD`. Actions look like `product.update`, `coupon.delete`, `category.create`. The history can be read but never edited or deleted, and never contains passwords.

**Sales report:** `GET /admin/reports/sales?from=YYYY-MM-DD&to=YYYY-MM-DD` (default: the last 30 days, at most one year).

```json
{ "from": "2026-11-12", "to": "2026-12-11", "timezone": "Asia/Kolkata",
  "totals": { "orders": 412, "cancelledOrders": 9, "deliveredOrders": 388, "salesPaise": 9876500, "deliveredSalesPaise": 9412000,
              "discountPaise": 215000, "deliveryFeesPaise": 142500, "averageOrderPaise": 24507 },
  "days": [{ "date": "2026-11-12", "orders": 14, "cancelledOrders": 0, "salesPaise": 331200 }],
  "topProducts": [{ "productId": "…", "name": "Tomato", "packs": 310, "salesPaise": 558000 }],
  "categories": [{ "slug": "vegetables", "name": "Vegetables", "packs": 2140, "salesPaise": 4212000 }] }
```

An order is counted on the day it was placed, in the shop's time zone (`BUSINESS_TIMEZONE`, default `Asia/Kolkata`; the summary's "today" uses the same zone). `salesPaise` is the bill total of every order that was not cancelled; product and category figures are item prices before coupons and delivery fees.

Every change is written to the `audit_logs` table (who, what, when; never passwords).

## 7. Outgoing webhooks (your provider relays)

The API never talks to a provider directly. It POSTs JSON to the URL you configure (with `Authorization: Bearer <…_WEBHOOK_TOKEN>` if set) and expects any 2xx; a JSON reply `{ "id": "…" }` is saved as the provider message id. Failures are retried up to 5 times with growing gaps.

| Setting | Payload |
|---|---|
| `SMS_WEBHOOK_URL` | `{ channel: "sms", purpose: "login_otp", to: "+91…", code: "1234", message: "1234 is your RocksCart login code…" }` |
| `WHATSAPP_WEBHOOK_URL` | `{ channel: "whatsapp", to: "+91…", template: "out_for_delivery" \| "delivered", title, body, data: { event, orderId, orderNumber } }` |
| `PUSH_WEBHOOK_URL` | `{ channel: "push", tokens: [{ token, platform }], title, body, data: { event, orderId, orderNumber } }` |

## 8. Connecting the Flutter app

Replace the sample-data calls in the Flutter project one by one:

| Flutter today | API call |
|---|---|
| `Catalogue.load()` reading `assets/data/catalogue.json` | `GET /categories`, `GET /products?limit=500`, `GET /banners`, `GET /config` |
| Search screen | `GET /products?q=` (or keep searching the loaded list) |
| Product page "More types" / "You may also like" | `GET /products/:slug` |
| Login + OTP screens, WhatsApp checkbox | `POST /auth/otp/request`, `POST /auth/otp/verify` (keep tokens in `flutter_secure_storage`) |
| `Store` addresses, wishlist, prefs, theme | `/me/addresses`, `/me/wishlist`, `/me/preferences` |
| Cart bill, coupon sheet | `POST /orders/quote` (cart stays on the phone) |
| `placeOrder` | `POST /orders` with a fresh `Idempotency-Key` per checkout attempt |
| "Forgot to add something?" (`addToOrderId`) | `POST /orders/quote` with `addToOrderId`, then `POST /orders/:id/additions`; countdown from `addItemsUntil` |
| Orders list, tracking screen | `GET /orders`, `GET /orders/:id` (`timeline`, `rider`) |
| Notifications screen | `GET /me/notifications`; "Also sent on WhatsApp" = `sentOnWhatsapp` |
| Chat screen | `POST /chat` |
| Prices | divide paise by 100 for display |

Pictures come as full URLs: use `Image.network` (ideally `cached_network_image`) instead of bundled assets.
