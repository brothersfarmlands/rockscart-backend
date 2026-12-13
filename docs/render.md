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
