# Free staging on Render + Supabase

- **Database and file storage:** Supabase free project (Mumbai). Use the *session pooler* connection string (IPv4) and add `?uselibpqcompat=true&sslmode=require`.
- **API:** Render free web service from this repo. Build `npm ci && npm run build`, start `npm run start:render`.

`start:render` runs `dist/cli/release.js` first: it applies migrations, loads the catalogue into an empty database and creates the first Super Admin from `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD`. Every step is safe on each start.

Supabase's pooler drops the startup `options` parameter, so set `DB_STARTUP_OPTIONS=off` and give the logins a search path once in the SQL editor:

```sql
ALTER ROLE rockscart_api SET search_path = rockscart, public;
ALTER ROLE postgres SET search_path = rockscart, public;
```

The free web service sleeps after 15 minutes idle; the first request after that takes about a minute.

## One-click setup

`render.yaml` describes the service. In Render choose **New > Blueprint**, pick this repo, then fill the values it asks for:

- `DATABASE_URL`: Supabase **Connect > Session pooler** string with the real password, plus `?uselibpqcompat=true&sslmode=require`.
- `S3_ENDPOINT`: `https://<project-ref>.supabase.co/storage/v1/s3`
- `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`: Supabase **Storage > S3 > Access keys**.
- `PUBLIC_MEDIA_BASE_URL`: `https://<project-ref>.supabase.co/storage/v1/object/public/rockscart-public`

Render generates `BOOTSTRAP_ADMIN_PASSWORD`; read it on the service's Environment page. Changing it there and redeploying resets that admin's password (at least 10 characters). A password changed in the admin panel is overwritten by this setting on the next restart, so change it here instead.

Create the buckets `rockscart-public` (public) and `rockscart-private` (private) in Supabase Storage first.
