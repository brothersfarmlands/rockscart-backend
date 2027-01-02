#!/usr/bin/env bash
# Compares this server with the live one: same public answers, pictures open, website and portals served, key settings present.
#   sudo bash check.sh
set -uo pipefail
LIVE=${LIVE_API:-https://api.rockscart.com}; HERE_API=http://127.0.0.1:3000; APP=/opt/rockscart; bad=0
# Picture links point to another host after the move, so only their file names are compared.
same() { sed -E 's#https?://[^"]*/#FILE/#g' | sha256sum; }
curl -sm 90 --retry 3 --retry-all-errors -fo /dev/null "$LIVE/v1/health" || echo "The live API does not answer (it may be asleep or suspended)."
say() { printf '%-5s %s\n' "$1" "$2"; [ "$1" = ok ] || bad=1; }
for p in ${PATHS:-/v1/health /v1/config /v1/delivery-areas /v1/categories /v1/products?limit=100 /v1/banners /v1/coupons}; do
  a=$(curl -sm 60 "$LIVE$p" | same); b=$(curl -sm 20 "$HERE_API$p" | same)
  c=$(curl -sm 20 -o /dev/null -w '%{http_code} %{size_download}b' "$HERE_API$p")
  [ "$a" = "$b" ] && say ok "$p same as live ($c)" || say DIFF "$p differs from live ($c)"
done
pics=$(curl -s "$HERE_API${LIST:-/v1/products?limit=100}" | grep -oE '/media/[^"?]+' | sort -u); n=0; f=0
for p in $pics; do n=$((n+1)); [ "$(curl -s -o /dev/null -w '%{http_code}' "$HERE_API$p")" = 200 ] || f=$((f+1)); done
[ $n -gt 0 ] && [ $f = 0 ] && say ok "$n product pictures open" || say BAD "pictures: $n checked, $f failed"
[ -s $APP/www/index.html ] && say ok "website and portals built" || say BAD "website missing"
for k in JWT_SECRET OTP_SECRET FIREBASE_SERVICE_ACCOUNT_JSON RAZORPAY_KEY_ID RAZORPAY_KEY_SECRET; do grep -q "^$k=." $APP/.env && say ok "$k set" || say BAD "$k missing"; done
grep -E '^(OTP_EXPOSE_DEV_CODE|NODE_ENV|ONLINE_PAYMENTS|OUTBOX_WORKER)=' $APP/.env
echo "errors in log: $(journalctl -u rockscart-api --since '-10 min' | grep -ciE 'error|exception')"
exit $bad
