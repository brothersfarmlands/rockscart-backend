#!/usr/bin/env bash
# Copies the database and pictures from the old hosting (Render + Supabase) to this server. The old side is only read.
#
# First save the old server's settings on this server:  sudo bash old-settings.sh
#
#   sudo bash import.sh           rehearsal or final copy. Refuses to replace existing data here...
#   sudo REPLACE=yes bash import.sh   ...unless told to. It first saves what is here to /opt/rockscart/backups.
#
# For the final copy, suspend the old server first so no order is written there after the copy, and add LIVE=yes:
# without it, pushes, alerts and timed jobs stay off so a rehearsal cannot message real people.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
OLD=${OLD_ENV:-/root/old.env}; APP=${APP:-/opt/rockscart}
[ -s "$OLD" ] || { echo "Missing $OLD"; exit 1; }
API_HOST=${API_HOST:-api.rockscart.com}
PG=${PG_BIN:-/usr/lib/postgresql/17/bin}
# Reads one setting without running the file as a script. Values may be quoted and span several lines.
old() { node -e '
  const v = require("util").parseEnv(require("fs").readFileSync(process.argv[1], "utf8").replace(/\r/g, ""))[process.argv[2]];
  if (v) process.stdout.write(v);' "$OLD" "$1"; }
set -a; . "$APP/db.env"; set +a
# libpq does not know the Node-only option uselibpqcompat.
OLD_URL=$(old MIGRATE_DATABASE_URL); OLD_URL=${OLD_URL:-$(old DATABASE_URL)}
OLD_URL=$(sed -E 's/([?&])uselibpqcompat=[^&]*&?/\1/; s/[?&]$//' <<<"$OLD_URL")
[ -n "$OLD_URL" ] || { echo "No DATABASE_URL in $OLD"; exit 1; }

HAS=$("$PG/psql" "$MIGRATE_DATABASE_URL" -Atc "SELECT to_regnamespace('rockscart') IS NOT NULL")
if [ "$HAS" = t ] && [ "${REPLACE:-}" != yes ]; then echo "This server already has RocksCart data. Use REPLACE=yes to replace it."; exit 1; fi

echo "Copying the database..."
DUMP=$(mktemp); trap 'rm -f "$DUMP" "$DUMP.m"' EXIT
# Two parts, because pg_dump ignores -n when -t is given.
"$PG/pg_dump" -Fc --no-owner --no-acl -n rockscart -f "$DUMP" "$OLD_URL"
"$PG/pg_dump" --no-owner --no-acl -t public.rockscart_migrations -f "$DUMP.m" "$OLD_URL"

command -v systemctl >/dev/null && systemctl stop rockscart-api || true
if [ "$HAS" = t ]; then
  (umask 077; "$PG/pg_dump" -Fc -f "$APP/backups/before-import-$(date +%s).dump" "$MIGRATE_DATABASE_URL")
  "$PG/psql" "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -qc 'DROP SCHEMA rockscart CASCADE; DROP TABLE IF EXISTS public.rockscart_migrations'
fi
"$PG/pg_restore" --no-owner --no-acl --exit-on-error --single-transaction -d "$MIGRATE_DATABASE_URL" "$DUMP"
"$PG/psql" "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -q -1 -f "$DUMP.m" >/dev/null

echo "Comparing row counts..."
COUNTS="SELECT format('SELECT %L, count(*) FROM rockscart.%I', tablename, tablename) FROM pg_tables WHERE schemaname='rockscart' ORDER BY tablename"
counts() { "$PG/psql" "$1" -Atc "$COUNTS" | sed 's/$/;/' | "$PG/psql" "$1" -At -v ON_ERROR_STOP=1; }
if diff <(counts "$OLD_URL") <(counts "$MIGRATE_DATABASE_URL"); then echo "All tables match."
else echo "Counts differ. If the old server is still running this is new activity; run again after stopping it."; [ "${ALLOW_DIFF:-}" = yes ] || exit 1; fi

echo "Copying pictures..."
cd "$APP/api"
(
  for k in S3_ENDPOINT S3_REGION S3_BUCKET_PUBLIC S3_BUCKET_PRIVATE S3_FORCE_PATH_STYLE S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY; do export "$k=$(old $k)"; done
  DATABASE_URL=$MIGRATE_DATABASE_URL STORAGE_DIR=$APP/storage node dist/cli/copy-media.js
)
id rockscart >/dev/null 2>&1 && chown -R rockscart: "$APP/storage"

# Keep the old settings (sign-in secrets, Firebase, Razorpay...), except those that describe the old hosting.
(umask 077; node -e '
  const env = require("util").parseEnv(require("fs").readFileSync(process.argv[1], "utf8").replace(/\r/g, ""));
  const skip = /^(PORT|DATABASE_URL|MIGRATE_DATABASE_URL|API_DB_ROLE|DB_STARTUP_OPTIONS|DB_POOL_MAX|NODE_VERSION|SEED_DEMO_STOCK|STORAGE_DRIVER|STORAGE_DIR|PUBLIC_MEDIA_BASE_URL|S3_[A-Z_]+|OUTBOX_WORKER|FIREBASE_SERVICE_ACCOUNT_JSON)$/;
  for (const [k, v] of Object.entries(env)) if (!skip.test(k)) console.log(`${k}="${v.replace(/[\\"`$]/g, "\\$&")}"`);' "$OLD" > "$APP/.env"
# The Firebase key is stored as base64: systemd would change the backslashes inside raw JSON.
FIREBASE=$(old FIREBASE_SERVICE_ACCOUNT_JSON | node -e '
  const v = require("fs").readFileSync(0, "utf8").trim();
  if (!v) process.exit(0);
  const tries = [v, v.replace(/\\(["\\])/g, "$1"), Buffer.from(v, "base64").toString("utf8")];
  for (const t of tries) { try { const j = JSON.parse(t); if (j.private_key) { process.stdout.write(Buffer.from(JSON.stringify(j)).toString("base64")); process.exit(0); } } catch {} }
  console.error("FIREBASE_SERVICE_ACCOUNT_JSON in the old settings cannot be read"); process.exit(1);')
[ -z "$FIREBASE" ] || echo "FIREBASE_SERVICE_ACCOUNT_JSON=$FIREBASE" >> "$APP/.env"
cat >> "$APP/.env" <<ENVEOF
PORT=3000
STORAGE_DRIVER=local
STORAGE_DIR=$APP/storage
PUBLIC_MEDIA_BASE_URL=https://$API_HOST/media
ENVEOF
# A rehearsal copy must not send pushes or alerts to real customers, riders and admins. The old server still does that.
if [ "${LIVE:-}" = yes ]; then echo "Notifications are ON (live copy)."
else echo "OUTBOX_WORKER=false" >> "$APP/.env"; echo "Rehearsal: notifications and timed jobs are OFF. Use LIVE=yes for the real switch."; fi
)
if command -v systemctl >/dev/null && [ -d /run/systemd/system ]; then
  systemctl restart rockscart-api
  for _ in $(seq 30); do curl -fs http://127.0.0.1:3000/v1/health && { echo; echo "Import finished; the API is running."; exit 0; }; sleep 2; done
  echo "The API did not start: journalctl -u rockscart-api -n 50"; exit 1
fi
