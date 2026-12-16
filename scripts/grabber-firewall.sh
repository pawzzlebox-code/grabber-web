#!/bin/sh
# Idempotent host netfilter hardening for Grabber Public (CRIT-01):
#   - Locks inbound TCP/UDP 80 & 443 in BOTH DOCKER-USER (Docker port-forwarded
#     containers) and INPUT (host listeners) strictly to official Cloudflare IPv4/IPv6 CIDRs.
#   - Blocks all unsolicited external inbound traffic to container ports (e.g. 3000, 4416)
#     and unexposed host ports on eth0 while preserving SSH (:22), loopback, ICMP/ICMPv6,
#     and outbound container IPv6 /65 rotation.
set -eu

IFACE="${EXT_IFACE:-eth0}"

CF_V4="
173.245.48.0/20
103.21.244.0/22
103.22.200.0/22
103.31.4.0/22
141.101.64.0/18
108.162.192.0/18
190.93.240.0/20
188.114.96.0/20
197.234.240.0/22
198.41.128.0/17
162.158.0.0/15
104.16.0.0/13
104.24.0.0/14
172.64.0.0/13
131.0.72.0/22
"

CF_V6="
2400:cb00::/32
2606:4700::/32
2803:f800::/32
2405:b500::/32
2405:8100::/32
2a06:98c0::/29
2c0f:f248::/32
"

# --- IPv4 ---
iptables -N GRABBER-L4-4 2>/dev/null || true
iptables -F GRABBER-L4-4
iptables -A GRABBER-L4-4 -p tcp -j RETURN
iptables -A GRABBER-L4-4 -p udp -j RETURN
iptables -A GRABBER-L4-4 -j DROP

iptables -N GRABBER-CF4 2>/dev/null || true
iptables -F GRABBER-CF4
for cidr in $CF_V4; do
  iptables -A GRABBER-CF4 -s "$cidr" -j RETURN
done
iptables -A GRABBER-CF4 -j DROP

iptables -N DOCKER-USER 2>/dev/null || true
iptables -F DOCKER-USER
iptables -A DOCKER-USER -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
iptables -A DOCKER-USER -m conntrack --ctstate INVALID -j DROP
iptables -A DOCKER-USER -p icmp -j RETURN
iptables -A DOCKER-USER ! -i "$IFACE" -j RETURN
iptables -A DOCKER-USER -i "$IFACE" -j GRABBER-L4-4
iptables -A DOCKER-USER -i "$IFACE" -p tcp -m multiport ! --dports 80,443 -j DROP
iptables -A DOCKER-USER -i "$IFACE" -p udp -m multiport ! --dports 80,443 -j DROP
iptables -A DOCKER-USER -i "$IFACE" -p tcp -m multiport --dports 80,443 -j GRABBER-CF4
iptables -A DOCKER-USER -i "$IFACE" -p udp -m multiport --dports 80,443 -j GRABBER-CF4
iptables -A DOCKER-USER -j RETURN

iptables -N GRABBER-INPUT4 2>/dev/null || true
iptables -F GRABBER-INPUT4
iptables -A GRABBER-INPUT4 -i lo -j RETURN
iptables -A GRABBER-INPUT4 ! -i "$IFACE" -j RETURN
iptables -A GRABBER-INPUT4 -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
iptables -A GRABBER-INPUT4 -m conntrack --ctstate INVALID -j DROP
iptables -A GRABBER-INPUT4 -p icmp -j RETURN
iptables -A GRABBER-INPUT4 -j GRABBER-L4-4
iptables -A GRABBER-INPUT4 -p tcp --dport 22 -m conntrack --ctstate NEW \
  -m hashlimit --hashlimit-above 20/min --hashlimit-burst 20 \
  --hashlimit-mode srcip --hashlimit-name grabber_ssh4 --hashlimit-htable-expire 60000 -j DROP
iptables -A GRABBER-INPUT4 -p tcp --dport 22 -j RETURN
iptables -A GRABBER-INPUT4 -p tcp -m multiport ! --dports 22,80,443 -m conntrack --ctstate NEW -j DROP
iptables -A GRABBER-INPUT4 -p udp -m multiport ! --dports 80,443 -m conntrack --ctstate NEW -j DROP
iptables -A GRABBER-INPUT4 -p tcp -m multiport --dports 80,443 -j GRABBER-CF4
iptables -A GRABBER-INPUT4 -p udp -m multiport --dports 80,443 -j GRABBER-CF4
iptables -C INPUT -j GRABBER-INPUT4 2>/dev/null || iptables -I INPUT 1 -j GRABBER-INPUT4

# --- IPv6 ---
ip6tables -N GRABBER-L4-6 2>/dev/null || true
ip6tables -F GRABBER-L4-6
ip6tables -A GRABBER-L4-6 -p tcp -j RETURN
ip6tables -A GRABBER-L4-6 -p udp -j RETURN
ip6tables -A GRABBER-L4-6 -j DROP

ip6tables -N GRABBER-CF6 2>/dev/null || true
ip6tables -F GRABBER-CF6
for cidr6 in $CF_V6; do
  ip6tables -A GRABBER-CF6 -s "$cidr6" -j RETURN
done
ip6tables -A GRABBER-CF6 -j DROP

ip6tables -N DOCKER-USER 2>/dev/null || true
ip6tables -F DOCKER-USER
ip6tables -A DOCKER-USER -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
ip6tables -A DOCKER-USER -m conntrack --ctstate INVALID -j DROP
ip6tables -A DOCKER-USER -p ipv6-icmp -j RETURN
ip6tables -A DOCKER-USER ! -i "$IFACE" -j RETURN
ip6tables -A DOCKER-USER -i "$IFACE" -j GRABBER-L4-6
ip6tables -A DOCKER-USER -i "$IFACE" -p tcp -m multiport ! --dports 80,443 -j DROP
ip6tables -A DOCKER-USER -i "$IFACE" -p udp -m multiport ! --dports 80,443 -j DROP
ip6tables -A DOCKER-USER -i "$IFACE" -p tcp -m multiport --dports 80,443 -j GRABBER-CF6
ip6tables -A DOCKER-USER -i "$IFACE" -p udp -m multiport --dports 80,443 -j GRABBER-CF6
ip6tables -A DOCKER-USER -j RETURN

ip6tables -N GRABBER-INPUT6 2>/dev/null || true
ip6tables -F GRABBER-INPUT6
ip6tables -A GRABBER-INPUT6 -i lo -j RETURN
ip6tables -A GRABBER-INPUT6 ! -i "$IFACE" -j RETURN
ip6tables -A GRABBER-INPUT6 -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
ip6tables -A GRABBER-INPUT6 -m conntrack --ctstate INVALID -j DROP
ip6tables -A GRABBER-INPUT6 -p ipv6-icmp -j RETURN
ip6tables -A GRABBER-INPUT6 -j GRABBER-L4-6
ip6tables -A GRABBER-INPUT6 -p tcp --dport 22 -m conntrack --ctstate NEW \
  -m hashlimit --hashlimit-above 20/min --hashlimit-burst 20 \
  --hashlimit-mode srcip --hashlimit-srcmask 64 --hashlimit-name grabber_ssh6 --hashlimit-htable-expire 60000 -j DROP
ip6tables -A GRABBER-INPUT6 -p tcp --dport 22 -j RETURN
ip6tables -A GRABBER-INPUT6 -p tcp -m multiport ! --dports 22,80,443 -m conntrack --ctstate NEW -j DROP
ip6tables -A GRABBER-INPUT6 -p udp -m multiport ! --dports 80,443 -m conntrack --ctstate NEW -j DROP
ip6tables -A GRABBER-INPUT6 -p tcp -m multiport --dports 80,443 -j GRABBER-CF6
ip6tables -A GRABBER-INPUT6 -p udp -m multiport --dports 80,443 -j GRABBER-CF6
ip6tables -C INPUT -j GRABBER-INPUT6 2>/dev/null || ip6tables -I INPUT 1 -j GRABBER-INPUT6

echo "Grabber Cloudflare CIDR firewall applied to DOCKER-USER + INPUT (IPv4 & IPv6)."
