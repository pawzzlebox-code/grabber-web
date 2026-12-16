#!/bin/sh
# Daily: keep yt-dlp, yt-dlp-ejs, curl_cffi, bgutil-ytdlp-pot-provider, and
# gallery-dl current, then gracefully restart once /api/internal/health reports
# zero active jobs.
#
# Supports two deployment modes:
#   - DEPLOY_MODE=docker (default when docker-compose.public.yml exists):
#     reuses cached Node/Next.js build layers and refreshes only the final
#     Python extractor layer via EXTRACTOR_CACHE_BUST, then prunes dangling images.
#     (bgutil-pot is digest-pinned in docker-compose.public.yml rather than blind :latest pulls.)
#   - DEPLOY_MODE=pm2: upgrades host pip packages in place and runs `pm2 restart grabber`.
#
# Crontab example (daily at 22:00 UTC):
#   0 22 * * * DEPLOY_MODE=docker APP_DIR=/opt/grabber-public sh /opt/grabber-public/scripts/update-extractors.sh >> /var/log/grabber-update.log 2>&1

PATH=/usr/local/bin:/usr/bin:/bin
PKGS="yt-dlp yt-dlp-ejs gallery-dl curl_cffi bgutil-ytdlp-pot-provider"
APP_DIR="${APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
COMPOSE_FILE="${COMPOSE_FILE:-$APP_DIR/docker-compose.public.yml}"
DEPLOY_MODE="${DEPLOY_MODE:-$([ -f "$COMPOSE_FILE" ] && echo docker || echo pm2)}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/api/internal/health}"

ENV_FILE="$APP_DIR/.env.public"
if [ -f "$ENV_FILE" ] && [ -z "${INTERNAL_HEALTH_TOKEN:-}" ]; then
  INTERNAL_HEALTH_TOKEN=$(grep -E '^INTERNAL_HEALTH_TOKEN=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d '\r' || true)
fi

stamp() { date -u +%FT%TZ; }

idle() {
  if [ -n "${INTERNAL_HEALTH_TOKEN:-}" ]; then
    resp=$(curl -s -m 10 -H "x-internal-token: $INTERNAL_HEALTH_TOKEN" "$HEALTH_URL")
  else
    resp=$(curl -s -m 10 "$HEALTH_URL")
  fi
  printf '%s' "$resp" | python3 -c '
import sys, json
d = json.load(sys.stdin)
sys.exit(0 if d.get("ok") and d.get("activeVideoJobs") == 0 and d.get("activePhotoJobs") == 0 else 1)
' 2>/dev/null
}

wait_until_idle() {
  i=0
  while [ $i -lt 24 ]; do
    if idle; then
      return 0
    fi
    i=$((i + 1))
    sleep 300
  done
  return 1
}

if [ "$DEPLOY_MODE" = "docker" ]; then
  echo "$(stamp) docker mode: refreshing extractor layer (cached Next.js build)"
  cd "$APP_DIR" || exit 1
  CACHE_BUST="$(date -u +%FT%H)"
  if [ -f "$ENV_FILE" ]; then
    docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" build --build-arg EXTRACTOR_CACHE_BUST="$CACHE_BUST" web >/dev/null
    if wait_until_idle; then
      docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d web bgutil-pot >/dev/null
      echo "$(stamp) recreated web + bgutil-pot containers"
    else
      echo "$(stamp) still busy after 2h; new image built and ready for next restart"
    fi
  else
    docker compose -f "$COMPOSE_FILE" build --build-arg EXTRACTOR_CACHE_BUST="$CACHE_BUST" web >/dev/null
    if wait_until_idle; then
      docker compose -f "$COMPOSE_FILE" up -d web bgutil-pot >/dev/null
      echo "$(stamp) recreated web + bgutil-pot containers"
    else
      echo "$(stamp) still busy after 2h; new image built and ready for next restart"
    fi
  fi
  docker image prune -f >/dev/null 2>&1 || true
  exit 0
fi

versions() {
  pip3 show $PKGS 2>/dev/null | grep -E '^(Name|Version):' | awk '{print $2}' | paste -sd' ' -
}

before=$(versions)
pip3 install -q -U --break-system-packages --no-deps $PKGS 2>&1 | grep -v 'Running pip as'
after=$(versions)
echo "$(stamp) $after"
[ "$before" = "$after" ] && exit 0

if wait_until_idle; then
  pm2 restart grabber >/dev/null && echo "$(stamp) restarted grabber"
else
  echo "$(stamp) still busy after 2h; workers pick the update up on the next restart"
fi
