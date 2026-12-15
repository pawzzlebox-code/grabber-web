import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('Stage 5A / BUG-11: Dockerfile installs all extractors, copies workers, runs non-root, and has HEALTHCHECK', () => {
  const src = fs.readFileSync(path.join(WEB_ROOT, 'Dockerfile'), 'utf-8')
  for (const pkg of ['yt-dlp', 'yt-dlp-ejs', 'curl_cffi', 'gallery-dl', 'bgutil-ytdlp-pot-provider']) {
    assert.ok(src.includes(pkg), `Dockerfile must install ${pkg}`)
  }
  assert.match(src, /COPY --from=builder.*\/app\/workers\s+\.\/workers/)
  assert.match(src, /^USER node$/m)
  assert.match(src, /HEALTHCHECK[\s\S]*\/api\/internal\/health/)
})

test('Stage 5A: docker-compose.public.yml binds loopback, includes bgutil-pot, and uses tmpfs /tmp', () => {
  const src = fs.readFileSync(path.join(WEB_ROOT, 'docker-compose.public.yml'), 'utf-8')
  assert.match(src, /bgutil-pot:/)
  assert.match(src, /BGUTIL_POT_BASE_URL:\s*http:\/\/bgutil-pot:4416/)
  assert.match(src, /"127\.0\.0\.1:3000:3000"/)
  assert.match(src, /tmpfs:/)
  assert.doesNotMatch(src, /GROQ_API_KEY|COOKIE_SECRET/)
})

test('Stage 5A: Caddyfile blocks /api/internal/* and sets security headers', () => {
  const src = fs.readFileSync(path.join(WEB_ROOT, 'Caddyfile'), 'utf-8')
  assert.match(src, /path\s+\/api\/internal\/\*/)
  assert.match(src, /respond\s+@internal\s+404/)
  assert.match(src, /X-Content-Type-Options\s+"nosniff"/)
  assert.match(src, /X-Frame-Options\s+"DENY"/)
})

test('Stage 5B: observability scripts & gitignore protect secrets and monitor /api/internal/health', () => {
  const alertSrc = fs.readFileSync(path.join(WEB_ROOT, 'scripts/health-alert.sh'), 'utf-8')
  assert.match(alertSrc, /\/api\/internal\/health/)
  assert.match(alertSrc, /ALERT_WEBHOOK_URL/)

  const updateSrc = fs.readFileSync(path.join(WEB_ROOT, 'scripts/update-extractors.sh'), 'utf-8')
  assert.match(updateSrc, /\/api\/internal\/health/)
  assert.match(updateSrc, /DEPLOY_MODE/)
  assert.doesNotMatch(updateSrc, /\/api\/debug/)

  const gitignoreSrc = fs.readFileSync(path.join(WEB_ROOT, '.gitignore'), 'utf-8')
  assert.match(gitignoreSrc, /^\.env\.public$/m)
})
