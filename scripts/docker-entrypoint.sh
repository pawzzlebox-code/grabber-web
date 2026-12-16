#!/bin/sh
set -e

# Enable container-local AnyIP route for the upper /65 of IPV6_ROTATE_PREFIX
# and enforce kernel-level UID-1000 egress SSRF isolation (blocks post-redirect,
# HLS/HTML secondary URL, DNS-rebinding, and raw C/Rust socket connections from
# reaching loopback:3000, RFC1918, cloud metadata, or self-IPs) while CAP_NET_ADMIN
# is active at boot, then permanently drop ALL capabilities with --no-new-privs.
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

  # Program kernel UID-1000 (node + yt-dlp/curl_cffi/gallery-dl/ffmpeg/deno/pot) egress guard
  if command -v iptables >/dev/null 2>&1; then
    iptables -N GRABBER_EGRESS4 2>/dev/null || true
    iptables -F GRABBER_EGRESS4
    iptables -A GRABBER_EGRESS4 -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
    # Allow Docker embedded DNS (127.0.0.11 — Docker nat OUTPUT rewrites dport 53 to an ephemeral port)
    # and bgutil-pot sidecar (127.0.0.1:4416)
    iptables -A GRABBER_EGRESS4 -d 127.0.0.11/32 -j RETURN
    iptables -A GRABBER_EGRESS4 -d 127.0.0.1/32 -p tcp --dport 4416 -j RETURN
    for cidr in \
      0.0.0.0/8 \
      10.0.0.0/8 \
      100.64.0.0/10 \
      127.0.0.0/8 \
      169.254.0.0/16 \
      172.16.0.0/12 \
      192.0.0.0/24 \
      192.0.2.0/24 \
      192.168.0.0/16 \
      198.18.0.0/15 \
      198.51.100.0/24 \
      203.0.113.0/24 \
      224.0.0.0/4 \
      240.0.0.0/4; do
      iptables -A GRABBER_EGRESS4 -d "$cidr" -j REJECT
    done
    if [ -n "${SELF_IPV4:-}" ]; then
      iptables -A GRABBER_EGRESS4 -d "${SELF_IPV4}" -j REJECT 2>/dev/null || true
    fi
    iptables -C OUTPUT -m owner --uid-owner 1000 -j GRABBER_EGRESS4 2>/dev/null || \
      iptables -I OUTPUT 1 -m owner --uid-owner 1000 -j GRABBER_EGRESS4
  fi

  if command -v ip6tables >/dev/null 2>&1; then
    WEB_V6="${DOCKER_WEB_IPV6:-2a02:c207:2384:8571:4000::10}"
    ip6tables -N GRABBER_EGRESS6 2>/dev/null || true
    ip6tables -F GRABBER_EGRESS6
    ip6tables -A GRABBER_EGRESS6 -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
    ip6tables -A GRABBER_EGRESS6 -p ipv6-icmp -j RETURN
    # Allow bgutil-pot sidecar over IPv6 loopback and shared-netns dual-stack IP
    ip6tables -A GRABBER_EGRESS6 -d ::1/128 -p tcp --dport 4416 -j RETURN
    ip6tables -A GRABBER_EGRESS6 -d "${WEB_V6}/128" -p tcp --dport 4416 -j RETURN 2>/dev/null || true
    for cidr6 in \
      ::/128 \
      ::1/128 \
      ::/96 \
      ::ffff:0:0/96 \
      ::ffff:0:0:0/96 \
      64:ff9b::/96 \
      64:ff9b:1::/48 \
      100::/64 \
      2001::/32 \
      2001:2::/48 \
      2001:db8::/32 \
      2002::/16 \
      fc00::/7 \
      fe80::/10 \
      fec0::/10 \
      ff00::/8; do
      ip6tables -A GRABBER_EGRESS6 -d "$cidr6" -j REJECT 2>/dev/null || true
    done
    if [ -n "${IPV6_ROTATE_PREFIX:-}" ]; then
      ip6tables -A GRABBER_EGRESS6 -d "${IPV6_ROTATE_PREFIX}" -j REJECT 2>/dev/null || true
    fi
    if [ -n "${DOCKER_IPV6_SUBNET:-}" ]; then
      ip6tables -A GRABBER_EGRESS6 -d "${DOCKER_IPV6_SUBNET}" -j REJECT 2>/dev/null || true
    fi
    ip6tables -C OUTPUT -m owner --uid-owner 1000 -j GRABBER_EGRESS6 2>/dev/null || \
      ip6tables -I OUTPUT 1 -m owner --uid-owner 1000 -j GRABBER_EGRESS6
  fi

  mkdir -p "${TMPDIR:-/var/tmp}/grabber-downloads" "${TMPDIR:-/var/tmp}/grabber-photos" /data
  chown -R node:node "${TMPDIR:-/var/tmp}/grabber-downloads" "${TMPDIR:-/var/tmp}/grabber-photos" /data 2>/dev/null || true
  exec setpriv --reuid=node --regid=node --init-groups --inh-caps=-all --bounding-set=-all --no-new-privs "$@"
fi

exec "$@"
