#!/bin/sh
# Lightweight health & disk watchdog for Grabber Public (run every 5 min via cron).
#
# Checks http://127.0.0.1:3000/api/internal/health:
#   - Service responds HTTP 200 with ok=true
#   - Free disk ratio stays above MIN_FREE_PCT (default 25%)
#   - Temp storage stays below MAX_TEMP_MB (default 2500 MB)
#
# Sends a concise JSON webhook alert (Discord/Slack compatible) with a cooldown
# file in /run/grabber-health (never world-writable /tmp) so an ongoing incident
# doesn't spam every 5 minutes.
#
# Crontab example:
#   */5 * * * * sh /opt/grabber-public/scripts/health-alert.sh >> /var/log/grabber-health.log 2>&1

set -eu

APP_DIR="${APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
ENV_FILE="$APP_DIR/.env.public"

# Read optional ALERT_WEBHOOK_URL and INTERNAL_HEALTH_TOKEN from .env.public when unset in cron
if [ -f "$ENV_FILE" ]; then
  if [ -z "${ALERT_WEBHOOK_URL:-}" ]; then
    ALERT_WEBHOOK_URL=$(grep -E '^ALERT_WEBHOOK_URL=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d '\r' || true)
  fi
  if [ -z "${INTERNAL_HEALTH_TOKEN:-}" ]; then
    INTERNAL_HEALTH_TOKEN=$(grep -E '^INTERNAL_HEALTH_TOKEN=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d '\r' || true)
  fi
fi

HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/api/internal/health}"
MIN_FREE_PCT="${MIN_FREE_PCT:-25}"
MAX_TEMP_MB="${MAX_TEMP_MB:-2500}"
COOLDOWN_SEC="${COOLDOWN_SEC:-900}"
ALERT_WEBHOOK_URL="${ALERT_WEBHOOK_URL:-}"
INTERNAL_HEALTH_TOKEN="${INTERNAL_HEALTH_TOKEN:-}"

if [ "$(id -u)" = "0" ] && [ -d /run ] && [ -w /run ]; then
  STAMP_DIR="/run/grabber-health"
else
  STAMP_DIR="${XDG_RUNTIME_DIR:-${HOME:-/var/tmp}/.cache}/grabber-health"
fi
mkdir -p -m 700 "$STAMP_DIR"
STAMP_FILE="$STAMP_DIR/last-alert"

now() { date +%s; }
iso() { date -u +%FT%TZ; }

send_alert() {
  msg="$1"
  echo "$(iso) ALERT: $msg"
  [ -z "$ALERT_WEBHOOK_URL" ] && return 0

  if [ -f "$STAMP_FILE" ] && [ ! -L "$STAMP_FILE" ]; then
    last=$(cat "$STAMP_FILE" 2>/dev/null || echo 0)
    diff=$(($(now) - last))
    if [ "$diff" -lt "$COOLDOWN_SEC" ]; then
      echo "$(iso) (alert suppressed by ${COOLDOWN_SEC}s cooldown)"
      return 0
    fi
  fi

  rm -f "$STAMP_FILE"
  now > "$STAMP_FILE"
  chmod 600 "$STAMP_FILE" 2>/dev/null || true
  payload=$(python3 -c 'import json,sys; m=sys.argv[1]; print(json.dumps({"content": m, "text": m}))' "[Grabber Public] $msg")
  curl -fsS -m 10 -H "Content-Type: application/json" -d "$payload" "$ALERT_WEBHOOK_URL" >/dev/null 2>&1 || true
}

if [ -n "$INTERNAL_HEALTH_TOKEN" ]; then
  body=$(curl -fsS -m 8 -H "x-internal-token: $INTERNAL_HEALTH_TOKEN" "$HEALTH_URL" 2>/dev/null || true)
else
  body=$(curl -fsS -m 8 "$HEALTH_URL" 2>/dev/null || true)
fi

if [ -z "$body" ]; then
  send_alert "Health endpoint unreachable at $HEALTH_URL"
  exit 1
fi

check_out=$(printf '%s' "$body" | python3 -c '
import sys, json
d = json.load(sys.stdin)
min_free_pct = float(sys.argv[1])
max_temp_mb = float(sys.argv[2])
if not d.get("ok"):
    print("FAIL: health ok=false")
    sys.exit(0)
free_b = d.get("diskFreeBytes")
total_b = d.get("diskTotalBytes")
temp_b = d.get("tempBytes") or 0
if free_b is not None and total_b:
    pct = (free_b / total_b) * 100.0
    if pct < min_free_pct:
        print(f"FAIL: low disk ({pct:.1f}% free, {free_b/1e9:.2f} GB left)")
        sys.exit(0)
temp_mb = temp_b / (1024 * 1024)
if temp_mb > max_temp_mb:
    print(f"FAIL: temp dir high ({temp_mb:.0f} MB > {max_temp_mb:.0f} MB)")
    sys.exit(0)
v = d.get("activeVideoJobs", 0)
p = d.get("activePhotoJobs", 0)
print(f"OK video={v} photo={p} temp={temp_mb:.0f}MB")
' "$MIN_FREE_PCT" "$MAX_TEMP_MB" 2>/dev/null || echo "FAIL: bad JSON from health endpoint")

case "$check_out" in
  OK*)
    echo "$(iso) $check_out"
    rm -f "$STAMP_FILE"
    ;;
  *)
    send_alert "$check_out"
    exit 1
    ;;
esac
