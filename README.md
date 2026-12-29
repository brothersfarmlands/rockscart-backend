# RocksCart Backend API v1

The self-hosted server for the RocksCart Flutter app and the future Super Admin / Rider web portal.

- **Node.js + TypeScript (NestJS)**, plain SQL through `pg` on **PostgreSQL 16+** (the `rockscart` schema from the database design).
- No Lovable Cloud, Supabase or other hosted dependency. You host the API, database and pictures wherever you like.
- Prices, totals, coupons, stock and permissions are decided on the server. The phone only sends *what* is being bought.

Direct SQL is used instead of an ORM because checkout needs row locks, the stock view and the delivery-photo trigger exactly as designed.

## What is included

| Area | What works |
|---|---|
| Customer sign-in | Mobile number + SMS code, refresh tokens that rotate, sign-out, blocked accounts cut off at once |
| Catalogue | 4 categories, 15 sub-categories, all 133 app products with pack sizes, pictures, Hindi names, search, "more types", banners (with video), coupons |
| Customer account | Profile, addresses, wishlist, notification + WhatsApp + theme preferences, notification inbox, phone registration for push |
| Orders | Bill preview, checkout (paid online), order list / tracking timeline, **"Forgot to add something?"** inside the time window with no extra delivery fee |
| Stock | One stock pool per product shared by its pack sizes, reserved at checkout, sold on delivery, returned on cancel; **per-product low-stock limit** that alerts every Super Admin |
| Super Admin API | Orders, assign rider, pack, cancel with refund deductions, alerts, delivery photo, packers and riders, customers, delivery areas, charges, stock, alerts, products, pack-size prices, coupons, banners, delivery terms, uploads, refunds list. **Since v1.1 the owner manages everything without a developer:** add / edit / switch off / delete categories and sub-categories, move products, delete unused products, pack sizes, coupons and banners, "More types of…" groups, chat answers, pages (drafts too), customer details, history of changes, sales report |
| Packer API | Paid orders without prices; pack, choose a rider, report a missing item or that no rider accepts within 10 minutes |
| Rider API | Only their assigned orders, without prices; accept, start delivery; **delivery needs a photo**, stored privately on the order |
| Customer updates | "Out for delivery" and "Delivered" in the app inbox, plus phone push and WhatsApp (WhatsApp only for customers who agreed) |
| Chat | Ready-made answers from the `chatbot_rules` table, live delivery terms, coupons, products and the customer's own latest order |

## What is NOT included yet

- **The Super Admin / Rider web portal screens.** This package is the API they will use.
- **The Flutter app is not yet connected.** It still uses its built-in sample data; `docs/api.md` maps each app action to its API call.
- ~~Online payments~~ **Razorpay is now built in** (`ONLINE_PAYMENTS=razorpay`, see `docs/payments.md`).
- **Real SMS, WhatsApp and push delivery.** The API hands each message to a webhook URL you configure; a small relay to your chosen provider (MSG91, Twilio, WhatsApp Business, Firebase) is still to be written. Until then messages are recorded but not sent.
- Server-side cart, saved cards/UPI ids, chatbot-answer editing endpoints, sub-category editing endpoints (tables exist; edit by SQL for now).

## Quick start (your computer)

Needs Node.js 20+ and PostgreSQL 16+.

```sh
# 1. database: an owner login for setup and a restricted login for the running API
createuser rockscart_owner --pwprompt
createuser rockscart_api --pwprompt
createdb rockscart --owner rockscart_owner

# 2. settings
cp .env.example .env        # fill in DATABASE_URL, MIGRATE_DATABASE_URL, JWT_SECRET, OTP_SECRET
set -a; . ./.env; set +a

# 3. install, build, set up
npm install
npm run build
npm run migrate                              # creates the tables, grants the API login its access
npm run seed:catalogue -- --demo-stock       # imports the app's products; DEMO stock numbers, see below
ADMIN_PASSWORD='choose-a-long-password' npm run create-admin -- --email you@example.com --name "Your Name"

# 4. run
npm start                                    # http://localhost:3000/v1/health
```

With `OTP_EXPOSE_DEV_CODE=true` the login code is returned in the API response (`devCode`), so the app can be tried without an SMS provider. **Never in production** – the server refuses to start with it.
With `OTP_DEV_FIXED_CODE=1234` every phone number gets the code `1234` (it must have `OTP_LENGTH` digits). Also
development only: the server refuses to start in production while it is set.

### Docker

`docker compose up --build` starts PostgreSQL and the API (set `DB_OWNER_PASSWORD`, `JWT_SECRET`, `OTP_SECRET` in `.env`). Then run the three setup commands inside the container:
`docker compose exec api node dist/cli/migrate.js`, `docker compose exec api node dist/cli/seed-catalogue.js --demo-stock`, `docker compose exec -e ADMIN_PASSWORD=... api node dist/cli/create-admin.js --email you@example.com`.
The compose file is for trying things out: it uses the owner login for the API. **The Docker files were written but not run during development** – check them on your machine.

## Stock: demo numbers versus real numbers

`--demo-stock` gives every product made-up stock (about 40 of its largest pack, alert at about 5) so the app has something to sell. Without the flag every product starts at **zero stock and shows as out of stock**. Before going live, set each product's real stock and its own low-stock limit through the admin API (`POST /v1/admin/inventory/:productId/adjust`, `PATCH /v1/admin/products/:id`).

Stock is counted in one unit per product: grams, millilitres or pieces. "1 kg" uses 1000 g; "6 pcs" uses 6 pieces. Five leafy items and two fruits are sold both by bunch/piece and by weight (for example *Apple: 4 pcs (500–600 g)* and *1 kg*); they are counted in grams using the middle of the printed weight (550 g). Adjust `stock_usage` if your real packs differ.

## Going live – checklist

1. `NODE_ENV=production`, long random `JWT_SECRET` and `OTP_SECRET`, HTTPS in front of the API (nginx, Caddy or your host's load balancer).
2. `DATABASE_URL` uses the restricted `rockscart_api` login; only `npm run migrate` uses the owner login. Database reachable from the API only, with backups.
3. `SMS_WEBHOOK_URL` set (required). `WHATSAPP_WEBHOOK_URL`, `PUSH_WEBHOOK_URL` when those providers are ready.
4. `ONLINE_PAYMENTS=razorpay`. Every order is paid online, so with `disabled` nobody can order.
5. Pictures: with `STORAGE_DRIVER=local`, keep `STORAGE_DIR` on a persistent, backed-up disk. With `s3`, the private bucket must not be public. **The S3 driver was written but not run against a real bucket** – test an upload and a delivery photo before relying on it.
6. Real stock, limits, support phone/email (`PUT /v1/admin/settings/support`), and the customer's real banner video.
7. Rate limiting for the whole API (requests per IP) belongs in your reverse proxy. The API itself limits login codes per phone number and locks staff accounts after wrong passwords.

## Upgrading from v1.0 to v1.1

Replace the code, then run `npm ci`, `npm run build` and `npm run migrate` once with the database owner login (and `API_DB_ROLE` set as before). The migrate step adds file 004 and gives the API login permission to delete the few things the Super Admin may now remove. No existing data changes. Optional new setting: `BUSINESS_TIMEZONE` (default `Asia/Kolkata`).

## Tests

```sh
# needs a PostgreSQL 16 you can create databases on; each test file makes and drops its own database
TEST_DATABASE_ADMIN_URL=postgres://postgres:password@localhost:5432/postgres npm test
```

83 tests run the real API against a real PostgreSQL, with the API connected through the restricted login. They cover sign-in limits, who can see what (customer / Super Admin / Rider), prices and coupons, the 30-minute window, stock under simultaneous orders, low-stock alerts, photo-only delivery, private photos and WhatsApp consent. They do not cover Docker, S3 storage, real SMS/WhatsApp/push providers, load, or the Flutter app.

## Decisions to confirm with the business

- **Adding items after the rider has left.** The agreed rule closes the window after 30 minutes or when the order is delivered/cancelled. An order that is already *out for delivery* inside the 30 minutes still accepts added items. Say if it should close when the rider leaves.
- **FIRST100** is enforced as first order only (cancelled orders do not count).
- **Customer cancellation** is allowed until the order is out for delivery; after that only the Super Admin can cancel.
- **Login code length** is 4 digits to match the app's OTP screen, with 5 tries per code and 5 codes per hour per number. Six digits is safer if the screen is changed.
- **Delivery photos** are kept as uploaded (location data inside the picture is not removed) and are visible only to the Super Admin and the rider who delivered.

## Layout

```
sql/            001 schema, 002 reference data (from the database design), 003 API additions, 004 admin management
seed/           the app's catalogue and pictures, loaded by seed:catalogue
src/auth        sign-in, tokens, sessions
src/catalogue   public catalogue, search, banners, coupons, chat
src/customer    profile, addresses, wishlist, preferences, notifications, devices
src/orders      price rules, stock, checkout, add-items, cancel, delivery
src/staff       Super Admin and Rider endpoints
src/notify      notification inbox + push/WhatsApp queue and sender
src/storage     local-folder and S3 file storage
src/cli         migrate, seed-catalogue, create-admin, worker
src/test        the 83 API tests
docs/api.md     every endpoint, with the Flutter mapping
```
