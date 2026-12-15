# How to Launch Grabber Public (Beginner-Friendly, Ultra-Low-Cost Guide)

No prior Docker or server experience needed. Just follow these steps top to bottom, copy-pasting the commands.

Your personal setup (PC Bridge, synced cookies, Gallery) stays **completely separate** on `private.downloadanyvideo.click`, so nothing you already use will break.

---

## How Much Does This Cost?

Because Grabber processes video (9:16 padding, H.264, `.srt` subtitles) **inside each user's own browser** and uses **Cloudflare's free tier** for DNS, SSL, and bot protection, your ongoing costs are tiny:

| Item | Cost | Notes |
|---|---|---|
| Domain (`downloadanyvideo.click`) | **\$0 extra** | You already own it |
| Cloudflare (DNS + SSL + Turnstile + WAF) | **\$0 / mo** | Free plan covers everything |
| Video processing & YouTube PO tokens | **\$0 / mo** | Runs in browser + local container |
| **Server (pick one below)** | **\$0 – \$4.50 / mo** | See options below |

### Cheapest Server Picks
1. **\$0 / month — Oracle Cloud "Always Free"**
   - Gives you a huge free server (up to 4 vCPU, **24 GB RAM**, 200 GB disk, 10 TB/month traffic) forever.
   - *Catch:* Sign-up requires a debit/credit card (they don't charge it) and sometimes says "Out of capacity" unless you switch the account to Pay-As-You-Go (still \$0 as long as you stay inside the Always Free limits).
2. **~\$4.50 / month — Hetzner Cloud (`CX22`) *(Easiest & Best Value)***
   - 2 vCPU, **4 GB RAM**, 40 GB fast SSD, **20 TB traffic**, and a **free IPv6 `/64`** (great for avoiding YouTube rate limits without paying for proxies).
   - Takes 2 minutes to sign up and just works.
3. **\$0 while testing — Test on your own PC first**
   - Before renting anything, you can test the whole public site locally with `cd web && npm run dev` and open `http://localhost:3000`.

> **Tip:** Do **not** pay for proxies or API keys when starting out. Launch at **\$0–\$4.50/mo**, and only add paid proxies later if traffic grows (by then a tip jar or Desktop App sales can cover it).

---

## Step 1: Rent the Server & Log In

1. Create a new server (**Ubuntu 24.04 LTS**) on **Hetzner** (`CX22`, choose any EU/US location) or **Oracle Cloud** (Always Free Ubuntu 24.04).
2. Write down the server's **IPv4 address** (looks like `123.45.67.89`).
3. Open **PowerShell** (Windows) or **Terminal** (Mac) on your computer and connect:
   ```bash
   ssh root@YOUR_SERVER_IP
   ```
   *(On Oracle Cloud, use `ssh -i your-key.key ubuntu@YOUR_SERVER_IP` and then run `sudo -i`.)*

---

## Step 2: Install Docker (1 Command)

Paste this into the server terminal and press Enter (takes ~1 minute):

```bash
curl -fsSL https://get.docker.com | sh
```

Check it worked:
```bash
docker --version
```
If it prints a version number, you're good!

---

## Step 3: Download the Public Site Code

First, push your new `public-revamp` branch from your PC to GitHub (run this **on your PC**, inside the `web` folder):
```bash
git push -u origin public-revamp
```

Then, **on your server**, clone just that branch:
```bash
git clone -b public-revamp YOUR_GITHUB_REPO_URL /opt/grabber-public
cd /opt/grabber-public
```

---

## Step 4: Set Up Free Bot Protection (Cloudflare Turnstile)

This stops scraper bots from abusing your server, without making normal humans click captchas.

1. Log into [Cloudflare Dashboard](https://dash.cloudflare.com).
2. In the left sidebar, click **Turnstile** → **Add widget**.
3. Name it `Grabber Public`, add hostname `downloadanyvideo.click`, choose **Managed** (or **Invisible**), and click **Create**.
4. Copy the two keys it gives you:
   - **Site Key** (public)
   - **Secret Key** (private)

---

## Step 5: Create Your Settings File (`.env.public`)

On your server, run:
```bash
cd /opt/grabber-public
cp .env.public.example .env.public
```

Generate a random session secret and print it:
```bash
openssl rand -hex 32
```

Now open `.env.public` in a simple text editor:
```bash
nano .env.public
```

Update these lines (leave everything else at the defaults!):
```env
PUBLIC_ORIGIN=https://downloadanyvideo.click
PUBLIC_DOMAIN=downloadanyvideo.click

TURNSTILE_SECRET_KEY=paste_your_secret_key_here
NEXT_PUBLIC_TURNSTILE_SITE_KEY=paste_your_site_key_here
TURNSTILE_SESSION_SECRET=paste_the_random_hex_from_openssl_here

# Admin dashboard (/admin) — pick any strong password (8+ chars)
ADMIN_SECRET=pick_a_strong_admin_password_here

# Optional quiet footer links (leave blank if you don't want them yet)
NEXT_PUBLIC_DESKTOP_URL=
NEXT_PUBLIC_SUPPORT_URL=
NEXT_PUBLIC_DMCA_EMAIL=
```

Save and exit `nano`: press **Ctrl+O**, press **Enter**, then press **Ctrl+X**.

---

## Step 6: Point Your Domain in Cloudflare

In Cloudflare Dashboard → select `downloadanyvideo.click` → **DNS → Records**:

1. **Keep your personal site safe first:**
   - Create an **A** record: Name = `private`, IPv4 = *your old droplet's IP*, Proxy = **Proxied (orange cloud)**.
   - Make sure your Cloudflare Access gate covers `private.downloadanyvideo.click` (and remove the gate from `downloadanyvideo.click` when you're ready to open it).
2. **Point the main domain to your new public server:**
   - Edit the **A** record for `@` (`downloadanyvideo.click`): set IPv4 = *your new server's IP*, Proxy = **Proxied (orange cloud)**.
   - Set **SSL/TLS → Overview** to **Full (strict)** (Caddy automatically gets a real SSL cert!).
3. **Add one free rate-limit rule (takes 30 seconds):**
   - Go to **Security → WAF → Rate limiting rules → Create rule**.
   - Rule name: `API burst protection`
   - If **URI Path** *starts with* `/api/`
   - Rate: `60` requests per `10 seconds` → Action: **Block** (or Managed Challenge).
   - Click **Deploy**.

---

## Step 7: Start the Site!

On your server:
```bash
cd /opt/grabber-public
set -a; source .env.public; set +a
docker compose -f docker-compose.public.yml up -d --build
```

*(First build takes ~3 minutes while it installs `yt-dlp`, `gallery-dl`, `ffmpeg`, and builds Next.js.)*

Check that all 3 containers are running (`web`, `bgutil-pot`, `caddy`):
```bash
docker compose -f docker-compose.public.yml ps
```

Check the internal health endpoint from the server:
```bash
curl -s http://127.0.0.1:3000/api/internal/health
```
You should see `{"ok":true,"activeVideoJobs":0,...}`.

Now open **https://downloadanyvideo.click** on your phone and test a YouTube link, an X link, and an Instagram post!

Open **https://downloadanyvideo.click/admin** to log in with your `ADMIN_SECRET` and view live traffic, per-platform success rates, bug reports submitted by users, and the maintenance mode toggle.

### Bonus: 1-Tap iPhone Share Sheet Shortcut
Grabber supports `https://downloadanyvideo.click/?url=...`, so you (and your users!) can create a 3-block Apple Shortcut in 30 seconds:
1. Open the iPhone **Shortcuts** app → tap **+** → enable **Show in Share Sheet** (accepts *URLs*).
2. Add action **URL Encode** (input: *Shortcut Input*).
3. Add action **Open URLs** → set URL to `https://downloadanyvideo.click/?url=` + *URL Encoded Text*.
4. Share the iCloud Shortcut link in your X launch thread — tapping **Share → Grabber** on any X/Instagram/YouTube post opens Grabber and starts fetching automatically!

---

## Step 8: Turn On Automatic Daily Updates & Alerts (Optional, 1 Minute)

This keeps `yt-dlp` updated every night (so YouTube never breaks) and pings you on Discord/Slack if disk ever gets low.

```bash
crontab -e
```
*(If it asks which editor, pick `1` for `nano`.)*

Paste these two lines at the bottom (replace the Discord webhook URL, or omit `ALERT_WEBHOOK_URL` if you don't want alerts yet):
```cron
0 22 * * * DEPLOY_MODE=docker APP_DIR=/opt/grabber-public sh /opt/grabber-public/scripts/update-extractors.sh >> /var/log/grabber-update.log 2>&1
*/5 * * * * ALERT_WEBHOOK_URL="" sh /opt/grabber-public/scripts/health-alert.sh >> /var/log/grabber-health.log 2>&1
```
Save & exit (`Ctrl+O`, `Enter`, `Ctrl+X`).

---

## Everyday Commands Cheat Sheet

Run these inside `/opt/grabber-public` on your server:

| What you want to do | Command |
|---|---|
| See live logs | `docker compose -f docker-compose.public.yml logs -f web` |
| Restart the site | `docker compose -f docker-compose.public.yml restart web` |
| Pull new code & rebuild | `git pull && set -a; source .env.public; set +a && docker compose -f docker-compose.public.yml up -d --build` |
| Check disk & active jobs | `curl -s http://127.0.0.1:3000/api/internal/health` |
| Stop everything | `docker compose -f docker-compose.public.yml down` |

### Quick Troubleshooting
- **Browser shows SSL error / 521:** Make sure ports `80` and `443` are open in your VPS firewall (on Oracle Cloud: open TCP 80 & 443 in the VCN Security List *and* run `sudo ufw allow 80,443/tcp` or `sudo iptables -F`).
- **"Verification required" error:** Double-check `TURNSTILE_SECRET_KEY` and `NEXT_PUBLIC_TURNSTILE_SITE_KEY` in `.env.public`, and rebuild with `docker compose -f docker-compose.public.yml up -d --build` (because `NEXT_PUBLIC_*` values are baked in at build time).
- **YouTube fails after a few weeks:** Run `sh /opt/grabber-public/scripts/update-extractors.sh` manually to pull the latest `yt-dlp`.

---

## Bonus (Later, Only If You Grow): Free IPv6 Rotation

If YouTube ever starts rate-limiting your Hetzner/Vultr server, you can turn on free IPv6 `/64` rotation (gives you billions of fresh IPv6 addresses at \$0):
1. Check your server's IPv6 `/64` prefix in your Hetzner/Vultr dashboard (e.g., `2a01:4f8:1c1c:1234::/64`).
2. Add `IPV6_ROTATE_PREFIX=2a01:4f8:1c1c:1234::/64` to `.env.public`.
3. Run once on the server:
   ```bash
   sudo sysctl -w net.ipv6.ip_nonlocal_bind=1
   echo "net.ipv6.ip_nonlocal_bind=1" | sudo tee /etc/sysctl.d/99-ipv6-rotate.conf
   sudo ip -6 route add local 2a01:4f8:1c1c:1234::/64 dev lo
   ```
4. Restart the `web` container.
