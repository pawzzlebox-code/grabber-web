#!/bin/sh
# Switches Caddy from zero-downtime `verify_if_given` to strict `require_and_verify`
# AFTER "Authenticated Origin Pulls" has been toggled ON in Cloudflare Dashboard
# (SSL/TLS -> Origin Server -> Authenticated Origin Pulls -> ON).
set -eu

APP_DIR="${APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
ENV_FILE="$APP_DIR/.env.public"
COMPOSE_FILE="$APP_DIR/docker-compose.public.yml"

if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: $ENV_FILE not found" >&2
  exit 1
fi

if grep -q '^CADDY_ORIGIN_PULL_MODE=' "$ENV_FILE"; then
  sed -i 's/^CADDY_ORIGIN_PULL_MODE=.*/CADDY_ORIGIN_PULL_MODE=require_and_verify/' "$ENV_FILE"
else
  printf '\nCADDY_ORIGIN_PULL_MODE=require_and_verify\n' >> "$ENV_FILE"
fi

cd "$APP_DIR"
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d --force-recreate caddy
echo "grabber-caddy reloaded with CADDY_ORIGIN_PULL_MODE=require_and_verify"
