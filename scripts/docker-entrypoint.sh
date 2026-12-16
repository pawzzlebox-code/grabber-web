#!/bin/sh
set -e

# Enable container-local AnyIP route for the upper /65 of IPV6_ROTATE_PREFIX
# when CAP_NET_ADMIN is granted at container boot, then permanently drop ALL
# Linux capabilities before starting the unprivileged `node` server process.
if [ "$(id -u)" = "0" ]; then
  if [ -n "$IPV6_ROTATE_PREFIX" ] && command -v ip >/dev/null 2>&1; then
    ROTATE_SUBPREFIX=$(python3 -c '
import os, ipaddress
raw = os.environ.get("IPV6_ROTATE_PREFIX", "").strip()
try:
    net = ipaddress.IPv6Network(raw, strict=False)
    if net.prefixlen < 127:
        upper = list(net.subnets(prefixlen_diff=1))[1]
        print(str(upper))
    else:
        print(str(net))
except Exception:
    pass
' 2>/dev/null || true)
    if [ -n "$ROTATE_SUBPREFIX" ]; then
      ip -6 route replace local "$ROTATE_SUBPREFIX" dev lo 2>/dev/null || true
    fi
  fi
  mkdir -p "${TMPDIR:-/var/tmp}/grabber-downloads" "${TMPDIR:-/var/tmp}/grabber-photos" /data
  chown -R node:node "${TMPDIR:-/var/tmp}/grabber-downloads" "${TMPDIR:-/var/tmp}/grabber-photos" /data 2>/dev/null || true
  exec setpriv --reuid=node --regid=node --init-groups --inh-caps=-all --bounding-set=-all "$@"
fi

exec "$@"
