#!/usr/bin/env bash
# One-server RocksCart staging setup for a fresh Ubuntu 24.04 EC2 instance (t3.micro / t4g.micro free tier).
# Installs PostgreSQL 16, Node.js 22, the API and the website + admin portal, behind Caddy with automatic HTTPS.
# Run as root (EC2 user data does this). Safe to re-run: it updates code and keeps the database, secrets and uploads.
#
#   BACKEND_REPO / BACKEND_REF    which API code to deploy
#   FRONTEND_REPO / FRONTEND_REF  which website/portal code to deploy
#   SITE_HOST                     public host name; default <public-ip>.sslip.io (works without any DNS change)
#   ADMIN_EMAIL                   first Super Admin login (password is generated, see /root/rockscart-admin.txt)
set -euo pipefail
BACKEND_REPO=${BACKEND_REPO:-https://github.com/brothersfarmlands/rockscart-backend.git}
BACKEND_REF=${BACKEND_REF:-main}
FRONTEND_REPO=${FRONTEND_REPO:-https://github.com/brothersfarmlands/rockscart-frontend.git}
FRONTEND_REF=${FRONTEND_REF:-main}
ADMIN_EMAIL=${ADMIN_EMAIL:-admin@rockscart.com}
APP=/opt/rockscart
export DEBIAN_FRONTEND=noninteractive

if [ -z "${SITE_HOST:-}" ]; then
  TOKEN=$(curl -sX PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')
  IP=$(curl -s -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4)
  SITE_HOST="${IP//./-}.sslip.io"
fi
echo "Site host: $SITE_HOST"

# 1 GB of RAM is tight for builds: add swap once.
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

apt-get update -y
apt-get install -y ca-certificates curl gnupg git postgresql-16 debian-keyring debian-archive-keyring apt-transport-https openssl
if ! command -v node >/dev/null || ! node -v | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y && apt-get install -y caddy
fi

id rockscart >/dev/null 2>&1 || useradd --system --create-home --home-dir $APP --shell /usr/sbin/nologin rockscart
mkdir -p $APP/storage $APP/www && chown -R rockscart: $APP

# Secrets are created once and kept.
ENV=$APP/.env
if [ ! -f $ENV ]; then
  OWNER_PW=$(openssl rand -hex 24); API_PW=$(openssl rand -hex 24)
  sudo -u postgres psql -v ON_ERROR_STOP=1 <<SQL
CREATE ROLE rockscart_owner LOGIN PASSWORD '$OWNER_PW';
CREATE ROLE rockscart_api LOGIN PASSWORD '$API_PW';
CREATE DATABASE rockscart OWNER rockscart_owner;
SQL
  cat > $ENV <<ENVEOF
NODE_ENV=development
PORT=3000
DATABASE_URL=postgres://rockscart_api:$API_PW@127.0.0.1:5432/rockscart
MIGRATE_DATABASE_URL=postgres://rockscart_owner:$OWNER_PW@127.0.0.1:5432/rockscart
API_DB_ROLE=rockscart_api
JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')
OTP_SECRET=$(openssl rand -base64 48 | tr -d '\n')
OTP_LENGTH=4
# STAGING ONLY: the login code is shown in the app instead of being sent by SMS. Turn off once SMS is connected.
OTP_EXPOSE_DEV_CODE=true
ONLINE_PAYMENTS=disabled
STORAGE_DRIVER=local
STORAGE_DIR=$APP/storage
PUBLIC_MEDIA_BASE_URL=https://$SITE_HOST/media
CORS_ORIGINS=https://$SITE_HOST,https://www.rockscart.com,https://rockscart.com
BUSINESS_TIMEZONE=Asia/Kolkata
OUTBOX_WORKER=true
ENVEOF
  chmod 600 $ENV && chown rockscart: $ENV
  FIRST_INSTALL=1
fi
sed -i "s#^PUBLIC_MEDIA_BASE_URL=.*#PUBLIC_MEDIA_BASE_URL=https://$SITE_HOST/media#; s#^CORS_ORIGINS=.*#CORS_ORIGINS=https://$SITE_HOST,https://www.rockscart.com,https://rockscart.com#" $ENV

fetch() { # repo ref dir
  if [ -d "$3/.git" ]; then git -C "$3" fetch -q origin "$2" && git -C "$3" checkout -q -f FETCH_HEAD
  else git clone -q "$1" "$3" && git -C "$3" checkout -q "$2"; fi
  chown -R rockscart: "$3"
}
fetch "$BACKEND_REPO" "$BACKEND_REF" $APP/api
fetch "$FRONTEND_REPO" "$FRONTEND_REF" $APP/web-src

cd $APP/api
sudo -u rockscart npm ci --no-audit --no-fund
sudo -u rockscart npm run build
sudo -u rockscart bash -c "set -a; . $ENV; set +a; DATABASE_URL=\$MIGRATE_DATABASE_URL node dist/cli/migrate.js"
if [ "${FIRST_INSTALL:-0}" = 1 ]; then
  sudo -u rockscart bash -c "set -a; . $ENV; set +a; node dist/cli/seed-catalogue.js --demo-stock"
  ADMIN_PW=$(openssl rand -base64 18 | tr -d '/+=\n')
  sudo -u rockscart bash -c "set -a; . $ENV; set +a; DATABASE_URL=\$MIGRATE_DATABASE_URL ADMIN_PASSWORD='$ADMIN_PW' node dist/cli/create-admin.js --email '$ADMIN_EMAIL' --name 'RocksCart Admin'"
  printf 'Portal: https://%s/admin\nEmail: %s\nPassword: %s\n' "$SITE_HOST" "$ADMIN_EMAIL" "$ADMIN_PW" > /root/rockscart-admin.txt
  chmod 600 /root/rockscart-admin.txt
fi

cd $APP/web-src
sudo -u rockscart npm ci --no-audit --no-fund
sudo -u rockscart bash -c "VITE_API_URL=https://$SITE_HOST npm run build"
rm -rf $APP/www && cp -r dist $APP/www && chown -R rockscart: $APP/www

cat > /etc/systemd/system/rockscart-api.service <<UNIT
[Unit]
Description=RocksCart API
After=network.target postgresql.service
[Service]
User=rockscart
WorkingDirectory=$APP/api
EnvironmentFile=$ENV
ExecStart=/usr/bin/node dist/main.js
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload && systemctl enable --now rockscart-api && systemctl restart rockscart-api

cat > /etc/caddy/Caddyfile <<CADDY
$SITE_HOST {
  encode gzip
  @api path /v1/* /media/*
  handle @api {
    reverse_proxy 127.0.0.1:3000
  }
  handle {
    root * $APP/www
    try_files {path} /index.html
    file_server
  }
}
CADDY
systemctl reload caddy || systemctl restart caddy
echo "Done: https://$SITE_HOST  (API health: https://$SITE_HOST/v1/health)"
