#!/usr/bin/env bash
# Deploys new commits of the two branches, as Render and Vercel did. Run every 5 minutes by rockscart-update.timer.
# If the new version does not install or answer, the previous one is put back and that commit is not tried again.
set -uo pipefail
APP=/opt/rockscart; . $APP/refs.env
exec 9>/run/rockscart-update.lock; flock -n 9 || exit 0
g() { sudo -u rockscart git -C "$APP/$1" "${@:2}"; }
oldb=$(g api rev-parse HEAD); oldw=$(g web-src rev-parse HEAD)
newb=$(g api ls-remote origin "refs/heads/$BACKEND_REF" | cut -f1); neww=$(g web-src ls-remote origin "refs/heads/$FRONTEND_REF" | cut -f1)
[ -n "$newb" ] && [ -n "$neww" ] || { echo "GitHub did not answer"; exit 0; }
[ "$oldb $oldw" = "$newb $neww" ] && exit 0
[ "$(cat $APP/failed-update 2>/dev/null)" = "$newb $neww" ] && exit 0
healthy() { for _ in $(seq 30); do curl -fsm 5 -o /dev/null http://127.0.0.1:3000/v1/health && return 0; sleep 2; done; return 1; }
echo "Updating to $newb $neww"
if SKIP_APT=yes BACKEND_REF=$newb FRONTEND_REF=$neww bash $APP/setup.sh && healthy; then echo "Updated."; exit 0; fi
echo "$newb $neww" > $APP/failed-update
echo "Update failed; putting back $oldb $oldw"
SKIP_APT=yes BACKEND_REF=$oldb FRONTEND_REF=$oldw bash $APP/setup.sh && healthy && echo "Previous version is back."
exit 1
