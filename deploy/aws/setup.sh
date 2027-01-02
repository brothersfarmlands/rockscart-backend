#!/usr/bin/env bash
# RocksCart on one AWS server (fresh Ubuntu 24.04): PostgreSQL 17, the API, the website and the staff portals,
# behind Caddy with automatic HTTPS. Run as root. Safe to re-run: it updates the code and keeps data, secrets and files.
#
#   sudo bash setup.sh            installs everything. Until the first import the API is not started.
#   sudo bash import.sh           copies database and pictures from the old hosting (see import.sh)
#
# Settings (environment):
#   API_HOST     public API name            default api.rockscart.com
#   WEB_HOSTS    website and portal names   default www/admin/packer/rider.rockscart.com and rockscart.com
#   TEST_HOST    extra name for testing before DNS is switched, default <public-ip>.sslip.io
#   BACKEND_REF / FRONTEND_REF              branches to deploy
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
API_HOST=${API_HOST:-api.rockscart.com}
WEB_HOSTS=${WEB_HOSTS:-"www.rockscart.com rockscart.com admin.rockscart.com packer.rockscart.com rider.rockscart.com"}
BACKEND_REPO=${BACKEND_REPO:-https://github.com/brothersfarmlands/rockscart-backend.git}
BACKEND_REF=${BACKEND_REF:-feat/firebase-auth-push}
FRONTEND_REPO=${FRONTEND_REPO:-https://github.com/brothersfarmlands/rockscart-frontend.git}
FRONTEND_REF=${FRONTEND_REF:-main}
APP=/opt/rockscart
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export DEBIAN_FRONTEND=noninteractive

if [ -z "${TEST_HOST:-}" ]; then
  TOKEN=$(curl -fsX PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')
  IP=$(curl -fs -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4)
  TEST_HOST="${IP//./-}.sslip.io"
fi

if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

if [ "${SKIP_APT:-}" != yes ]; then
apt-get update -y
apt-get install -y ca-certificates curl git openssl caddy unattended-upgrades
# PostgreSQL 17 from postgresql.org: pg_dump must be at least as new as the old database.
install -d /usr/share/postgresql-common/pgdg
curl -fsSo /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
. /etc/os-release
echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $VERSION_CODENAME-pgdg main" > /etc/apt/sources.list.d/pgdg.list
if ! command -v node >/dev/null || ! node -v | grep -q '^v22'; then curl -fsSL https://deb.nodesource.com/setup_22.x | bash -; fi
apt-get update -y
apt-get install -y postgresql-17 nodejs
fi

id rockscart >/dev/null 2>&1 || useradd --system --create-home --home-dir $APP --shell /usr/sbin/nologin rockscart
mkdir -p $APP/storage $APP/www $APP/backups
chown rockscart: $APP $APP/storage && chmod 755 $APP && chmod 700 $APP/backups

# Database logins are made once. The settings of the API itself come from the old hosting through import.sh.
if [ ! -f $APP/db.env ]; then
  OWNER_PW=$(openssl rand -hex 24); API_PW=$(openssl rand -hex 24)
  sudo -u postgres psql -v ON_ERROR_STOP=1 -q <<SQL
CREATE ROLE rockscart_owner LOGIN PASSWORD '$OWNER_PW';
CREATE ROLE rockscart_api LOGIN PASSWORD '$API_PW';
CREATE DATABASE rockscart OWNER rockscart_owner;
SQL
  (umask 077; cat > $APP/db.env <<ENVEOF
DATABASE_URL=postgres://rockscart_api:$API_PW@127.0.0.1:5432/rockscart
MIGRATE_DATABASE_URL=postgres://rockscart_owner:$OWNER_PW@127.0.0.1:5432/rockscart
API_DB_ROLE=rockscart_api
ENVEOF
  )
fi

fetch() { # repo ref dir
  [ -d "$3/.git" ] || sudo -u rockscart git clone -q "$1" "$3"
  sudo -u rockscart git -C "$3" fetch -q origin "$2"
  sudo -u rockscart git -C "$3" checkout -q -f FETCH_HEAD
}
cd $APP
fetch "$BACKEND_REPO" "$BACKEND_REF" $APP/api
fetch "$FRONTEND_REPO" "$FRONTEND_REF" $APP/web-src
(cd $APP/api && sudo -u rockscart npm ci --no-audit --no-fund && sudo -u rockscart npm run build)
(cd $APP/web-src && sudo -u rockscart npm ci --no-audit --no-fund && sudo -u rockscart env VITE_API_URL="https://$API_HOST" npm run build)
rm -rf $APP/www.new && cp -r $APP/web-src/dist $APP/www.new && rm -rf $APP/www && mv $APP/www.new $APP/www

cat > /etc/systemd/system/rockscart-api.service <<UNIT
[Unit]
Description=RocksCart API
After=network-online.target postgresql.service
Wants=network-online.target
ConditionPathExists=$APP/.env
[Service]
User=rockscart
WorkingDirectory=$APP/api
EnvironmentFile=$APP/.env
EnvironmentFile=$APP/db.env
ExecStartPre=/usr/bin/node dist/cli/release.js
ExecStart=/usr/bin/node dist/main.js
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$APP/storage
PrivateTmp=true
[Install]
WantedBy=multi-user.target
UNIT

# A copy of the database every night, kept 14 days on this server. AWS disk snapshots cover the loss of the server itself.
cat > /etc/systemd/system/rockscart-backup.service <<UNIT
[Unit]
Description=RocksCart nightly database copy
[Service]
Type=oneshot
EnvironmentFile=$APP/db.env
UMask=0077
ExecStart=/bin/bash -c 'set -e; f=$APP/backups/rockscart-\$\$(date +%%F).dump; pg_dump -Fc -f "\$\$f.part" "\$\$MIGRATE_DATABASE_URL"; mv "\$\$f.part" "\$\$f"; find $APP/backups -name "rockscart-*.dump" -mtime +14 -delete'
UNIT
cat > /etc/systemd/system/rockscart-backup.timer <<UNIT
[Unit]
Description=RocksCart nightly database copy
[Timer]
OnCalendar=*-*-* 03:30:00 Asia/Kolkata
Persistent=true
[Install]
WantedBy=timers.target
UNIT

# New commits are deployed by update.sh. It passes commit ids, so the branch names are kept from the run by hand.
if [ "${SKIP_APT:-}" != yes ]; then
  printf 'BACKEND_REF=%s\nFRONTEND_REF=%s\n' "$BACKEND_REF" "$FRONTEND_REF" > $APP/refs.env
  install -m 755 "$HERE/setup.sh" "$HERE/update.sh" $APP/
fi
cat > /etc/systemd/system/rockscart-update.service <<UNIT
[Unit]
Description=Deploy new RocksCart commits
[Service]
Type=oneshot
ExecStart=/bin/bash $APP/update.sh
UNIT
cat > /etc/systemd/system/rockscart-update.timer <<UNIT
[Unit]
Description=Deploy new RocksCart commits
[Timer]
OnBootSec=5min
OnUnitInactiveSec=5min
[Install]
WantedBy=timers.target
UNIT

cat > /etc/caddy/Caddyfile <<CADDY
$API_HOST, $TEST_HOST {
	encode gzip
	reverse_proxy 127.0.0.1:3000
}
${WEB_HOSTS// /, } {
	encode gzip
	root * $APP/www
	@assets path /assets/*
	header @assets Cache-Control "public, max-age=31536000, immutable"
	try_files {path} /index.html
	file_server
}
CADDY
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl daemon-reload
systemctl enable -q rockscart-api rockscart-backup.timer rockscart-update.timer && systemctl start rockscart-backup.timer rockscart-update.timer
systemctl reload caddy || systemctl restart caddy
[ -f $APP/.env ] && systemctl restart rockscart-api
echo "Installed. Test address: https://$TEST_HOST/v1/health"
[ -f $APP/.env ] || echo "Next: sudo bash $HERE/import.sh"
