# syntax=docker/dockerfile:1

# Stage 1: Install Node dependencies (cached across daily extractor updates)
FROM node:20-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci || npm install

# Stage 2: Build Next.js standalone app (cached across daily extractor updates)
FROM node:20-bookworm-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ARG NEXT_PUBLIC_TURNSTILE_SITE_KEY=""
ARG NEXT_PUBLIC_DESKTOP_URL=""
ARG NEXT_PUBLIC_SUPPORT_URL=""
ARG NEXT_PUBLIC_DMCA_EMAIL=""
ENV NEXT_PUBLIC_TURNSTILE_SITE_KEY=${NEXT_PUBLIC_TURNSTILE_SITE_KEY}
ENV NEXT_PUBLIC_DESKTOP_URL=${NEXT_PUBLIC_DESKTOP_URL}
ENV NEXT_PUBLIC_SUPPORT_URL=${NEXT_PUBLIC_SUPPORT_URL}
ENV NEXT_PUBLIC_DMCA_EMAIL=${NEXT_PUBLIC_DMCA_EMAIL}

RUN npm run build

# Stage 3: Pinned official Deno binary (eliminates unverified curl | sh in build; 2.9.9 supported by yt-dlp JSC)
FROM denoland/deno:bin-2.9.9@sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9 AS deno_bin

# Stage 4: Production runtime — OS tools cached, Next.js build copied, and
# Python extractors placed in a final cache-bustable layer so daily cron runs
# upgrade yt-dlp/gallery-dl in ~6s without rebuilding Next.js.
FROM node:20-bookworm-slim AS runner
WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      python3 python3-pip ffmpeg iproute2 iptables ca-certificates curl && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

COPY --from=deno_bin /deno /usr/local/bin/deno

ENV NODE_ENV=production
ENV PYTHONUTF8=1
ENV PYTHONIOENCODING=utf-8
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/workers ./workers
COPY --from=builder /app/scripts/docker-entrypoint.sh /usr/local/bin/grabber-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/grabber-entrypoint.sh && \
    chmod 755 /usr/local/bin/grabber-entrypoint.sh && \
    mkdir -p /data && chown node:node /data

ARG EXTRACTOR_CACHE_BUST="initial"
RUN echo "extractors:${EXTRACTOR_CACHE_BUST}" >/dev/null && \
    pip3 install --no-cache-dir -U --break-system-packages \
      yt-dlp yt-dlp-ejs curl_cffi gallery-dl bgutil-ytdlp-pot-provider

# Default to non-root `node`; when Compose runs grabber-entrypoint.sh as root to
# program the container's local IPv6 /65 AnyIP route and UID-1000 egress firewall,
# setpriv drops to `node` with `--no-new-privs` and strips all capabilities permanently.
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/internal/health >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/grabber-entrypoint.sh"]
CMD ["node", "server.js"]
