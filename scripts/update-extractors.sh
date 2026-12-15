#!/bin/sh
# Daily: keep the droplet's yt-dlp, its YouTube challenge solver and
# gallery-dl current, then reload the server once nothing is in flight.
#
# YouTube changes its player every few weeks. A yt-dlp that can't solve the
# new player's n challenge is served only storyboard images, which reaches
# the phone as "Requested format is not available" (seen 2026-12-03 with
# 2026.08.19). The Bridge already updates the PC's yt-dlp daily
# (bridge/src/ytdlp-update.ts); this does the same for the server.
#
# The long-lived Python workers import yt-dlp once, so an upgrade only takes
# effect after `pm2 restart grabber`. Jobs live only in memory, so the
# restart waits (up to 2 hours) for /api/debug to report none.
#
# Installed in root's crontab:
#   0 22 * * * sh /root/grabber-web/scripts/update-extractors.sh >> /var/log/grabber-update.log 2>&1

PATH=/usr/local/bin:/usr/bin:/bin
PKGS="yt-dlp yt-dlp-ejs gallery-dl"

versions() {
  pip3 show $PKGS 2>/dev/null | grep -E '^(Name|Version):' | awk '{print $2}' | paste -sd' ' -
}

idle() {
  curl -s -m 10 localhost:3000/api/internal/health | python3 -c '
import sys, json
d = json.load(sys.stdin)
sys.exit(0 if d.get("ok") and d.get("activeVideoJobs") == 0 and d.get("activePhotoJobs") == 0 else 1)
' 2>/dev/null
}

stamp() { date -u +%FT%TZ; }

before=$(versions)
# --no-deps: leave the system's requests/urllib3 alone; none of these need
# newer ones.
pip3 install -q -U --break-system-packages --no-deps $PKGS 2>&1 | grep -v 'Running pip as'
after=$(versions)
echo "$(stamp) $after"
[ "$before" = "$after" ] && exit 0

i=0
while [ $i -lt 24 ]; do
  if idle; then
    pm2 restart grabber >/dev/null && echo "$(stamp) restarted grabber"
    exit 0
  fi
  i=$((i + 1))
  sleep 300
done
echo "$(stamp) still busy after 2h; the workers pick the update up on the next restart"
