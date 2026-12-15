# syntax=docker/dockerfile:1
FROM node:20-bookworm-slim AS base

# Install Python extractors (yt-dlp + YouTube EJS solver + curl_cffi Chrome
# impersonation + bgutil PO token plugin + gallery-dl), ffmpeg, and deno.
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      python3 python3-pip ffmpeg ca-certificates curl unzip && \
    pip3 install --no-cache-dir --break-system-packages \
      yt-dlp yt-dlp-ejs curl_cffi gallery-dl bgutil-ytdlp-pot-provider && \
    curl -fsSL https://deno.land/install.sh | sh && \
    mv /root/.deno/bin/deno /usr/local/bin/deno && \
    apt-get clean && rm -rf /var/lib/apt/lists/* /root/.deno

# Install Node dependencies
FROM base AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci || npm install

# Build Next.js standalone app
FROM base AS builder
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

# Production runtime — non-root user, explicit Python workers copy (fixes BUG-11)
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PYTHONUTF8=1
ENV PYTHONIOENCODING=utf-8
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/workers ./workers
RUN mkdir -p /data && chown node:node /data

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/internal/health >/dev/null || exit 1

CMD ["node", "server.js"]
