# Deploying Grabber Public (`public-revamp`)

Step-by-step runbook for launching the public site while keeping your personal
instance (`master` + PC Bridge + cookies + Gallery) isolated behind Cloudflare Access.

---

## 1. Recommended VPS Specs

- **Minimum for open internet:** 2–4 vCPU, 4 GB RAM, 40+ GB NVMe (e.g., Hetzner Cloud CX22/CPX21 or Vultr).
- **Highly recommended:** A VPS that includes a **routed IPv6 `/64` subnet** (Hetzner/Vultr include one free) so `IPV6_ROTATE_PREFIX` rotates source IPs on every YouTube/CDN request at \$0 proxy cost.
- Keep your existing 1 GB droplet (or a separate container) strictly on `private.downloadanyvideo.click` behind Cloudflare Access.

---

## 2. Prepare the Public Environment

```bash
git clone -b public-revamp <your-web-repo-url> /opt/grabber-public
cd /opt/grabber-public
cp .env.public.example .env.public
```

Edit `.env.public`:
- `PUBLIC_ORIGIN=https://downloadanyvideo.click`
- `PUBLIC_DOMAIN=downloadanyvideo.click`
- `TURNSTILE_SECRET_KEY` & `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (from Cloudflare Dashboard → Turnstile → Managed/Invisible widget)
- `TURNSTILE_SESSION_SECRET=$(openssl rand -hex 32)`
- Optional: `IPV6_ROTATE_PREFIX=<your-routed-prefix>::/64`
- Optional: `FALLBACK_PROXY_URLS=socks5://...` (only used on upstream 429/bot-block)
- Optional quiet footer links: `NEXT_PUBLIC_DESKTOP_URL`, `NEXT_PUBLIC_SUPPORT_URL`, `NEXT_PUBLIC_DMCA_EMAIL`

---

## 3. Optional: Enable IPv6 `/64` Source Rotation (Linux VPS)

If your VPS has a routed IPv6 `/64` (e.g. `2a01:4f8:1c1c:1234::/64`), allow binding any IP inside it:

```bash
sudo sysctl -w net.ipv6.ip_nonlocal_bind=1
echo "net.ipv6.ip_nonlocal_bind=1" | sudo tee /etc/sysctl.d/99-ipv6-rotate.conf
sudo ip -6 route add local 2a01:4f8:1c1c:1234::/64 dev lo
```

*(Persist the `ip -6 route add local ...` command in a systemd oneshot unit or `/etc/rc.local` so it survives reboots, and set `network_mode: host` on `web` if binding host IPv6 addresses directly.)*

---

## 4. Start the Production Stack

```bash
cd /opt/grabber-public
set -a; source .env.public; set +a
docker compose -f docker-compose.public.yml up -d --build
```

Verify locally on the VPS:

```bash
curl -s http://127.0.0.1:3000/api/internal/health
# -> {"ok":true,"activeVideoJobs":0,"activePhotoJobs":0,"pools":{...},"tempBytes":0,...}
```

Verify externally (must return `404` from Caddy and `403` if bypassing):

```bash
curl -i https://downloadanyvideo.click/api/internal/health   # -> 404
curl -i https://downloadanyvideo.click/api/debug             # -> 404
curl -i https://downloadanyvideo.click/api/desktop           # -> 404
curl -i https://downloadanyvideo.click/api/gallery           # -> 404
```

---

## 5. Cloudflare DNS & WAF Rules

1. Point `downloadanyvideo.click` (proxied ☁️) to the public VPS IP.
2. Keep `private.downloadanyvideo.click` pointed at your personal droplet behind Cloudflare Access.
3. Add a Cloudflare WAF Rate Limiting rule (free tier):
   - Path starts with `/api/` → e.g. 60 requests / 10s per IP → Block/Managed Challenge.
4. Confirm Turnstile widget hostname includes `downloadanyvideo.click`.

---

## 6. Automated Daily Updates & Health Alerts (Cron)

```bash
sudo crontab -e
```

Add:

```cron
# Daily extractor update (waits until zero jobs in flight before recreating container)
0 22 * * * DEPLOY_MODE=docker APP_DIR=/opt/grabber-public sh /opt/grabber-public/scripts/update-extractors.sh >> /var/log/grabber-update.log 2>&1

# Every 5 min health + disk + temp-storage alert watchdog
*/5 * * * * ALERT_WEBHOOK_URL="https://discord.com/api/webhooks/YOUR_HOOK" sh /opt/grabber-public/scripts/health-alert.sh >> /var/log/grabber-health.log 2>&1
```

---

## 7. Soft-Launch Verification Drills

Before announcing publicly:
1. Run `npm test` (security, Stage 2, Stage 3, Stage 4, Stage 5 suites).
2. Test on **iOS Safari**, **Android Chrome**, and **Desktop Chrome**:
   - YouTube 720p/1080p + Audio Only
   - X single & multi-video (confirm direct CDN path in Network tab)
   - Instagram Reel & Photo Carousel (cookie-less)
   - Upload & Process local video + `.srt` + 9:16 pad
3. Confirm `/api/internal/health` `tempBytes` returns to `0` within 3 minutes of download completion.
4. Kill one Python worker (`docker exec grabber-public pkill -9 -f ytdlp_worker.py`) and verify the pool respawns and serves the next request cleanly.
