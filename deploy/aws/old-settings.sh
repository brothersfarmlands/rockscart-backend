#!/usr/bin/env bash
# Saves the old server's settings as /root/old.env from a paste, without showing them on screen.
# Copy them in Render > rockscart-api > Environment > Export > Copy env vars.
set -euo pipefail
OUT=${OLD_ENV:-/root/old.env}
T=$(mktemp); saved=$(stty -g)
trap 'stty "$saved"; rm -f "$T"' EXIT
# Not line by line: the terminal would cut lines over 4095 characters. Ends after 3 quiet seconds.
stty -echo -icanon min 1 time 0
printf '\n\n   PASTE HERE NOW (Ctrl+V). Nothing will show. Then wait 3 seconds.\n\n'
IFS= read -r -n1 -d '' first || true
{ printf '%s' "$first"; while IFS= read -r -t 3 -n 4096 -d '' part || [ -n "$part" ]; do printf '%s' "$part"; part=; done; } | tr '\r' '\n' > "$T"
echo >> "$T"
missing=
for k in DATABASE_URL JWT_SECRET OTP_SECRET S3_ENDPOINT S3_BUCKET_PUBLIC S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY; do
  grep -qE "^$k=." "$T" || missing="$missing $k"
done
if [ -n "$missing" ]; then echo "   Not saved. Missing:$missing"; exit 1; fi
install -m 600 "$T" "$OUT"
echo "   Saved $(grep -cE '^[A-Za-z_][A-Za-z0-9_]*=' "$OUT") settings. Names only:"
grep -oE '^[A-Za-z_][A-Za-z0-9_]*' "$OUT" | paste -sd' '
