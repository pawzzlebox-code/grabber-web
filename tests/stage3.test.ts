import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ConcurrencyTracker,
  SlidingWindowLimiter,
  clientIpFrom,
  pickFallbackProxy,
  redactProxyUrl,
} from '../lib/rate-limit.ts'
import {
  TURNSTILE_COOKIE_NAME,
  checkTurnstileRequest,
  mintSessionToken,
  verifySessionToken,
} from '../lib/turnstile.ts'
import { canonicalizeCacheUrl } from '../lib/url-canonical.ts'

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('Stage 3A: SlidingWindowLimiter enforces per-IP quota, retryAfterSec, and sliding expiry', () => {
  const lim = new SlidingWindowLimiter({ maxRequests: 2, windowMs: 10_000, maxKeys: 100 })
  assert.equal(lim.check('1.2.3.4', 1000).allowed, true)
  assert.equal(lim.check('1.2.3.4', 2000).allowed, true)

  const blocked = lim.check('1.2.3.4', 3000)
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.remaining, 0)
  assert.equal(blocked.retryAfterSec, 8) // 1000 + 10000 - 3000 = 8000ms -> 8s

  // Another IP is unaffected
  assert.equal(lim.check('5.6.7.8', 3000).allowed, true)

  // After window slides past t=1000, 1.2.3.4 is allowed again
  assert.equal(lim.check('1.2.3.4', 11_001).allowed, true)
})

test('Stage 3A: ConcurrencyTracker caps per-IP active jobs and releases idempotently', () => {
  const tracker = new ConcurrencyTracker(2)
  assert.equal(tracker.tryAcquire('1.1.1.1', 'job-a'), true)
  assert.equal(tracker.tryAcquire('1.1.1.1', 'job-b'), true)
  assert.equal(tracker.tryAcquire('1.1.1.1', 'job-c'), false)
  assert.equal(tracker.activeFor('1.1.1.1'), 2)

  tracker.release('job-a')
  tracker.release('job-a') // idempotent
  assert.equal(tracker.activeFor('1.1.1.1'), 1)
  assert.equal(tracker.tryAcquire('1.1.1.1', 'job-c'), true)

  tracker.release('job-b')
  tracker.release('job-c')
  assert.equal(tracker.totalActive, 0)
})

test('Stage 3A: clientIpFrom prefers CF-Connecting-IP, then X-Forwarded-For, then X-Real-IP', () => {
  const mk = (h: Record<string, string>) => ({ headers: new Headers(h) })
  assert.equal(clientIpFrom(mk({ 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '203.0.113.1' })), '198.51.100.7')
  assert.equal(clientIpFrom(mk({ 'x-forwarded-for': '203.0.113.1, 10.0.0.1' })), '203.0.113.1')
  assert.equal(clientIpFrom(mk({ 'x-real-ip': '203.0.113.9' })), '203.0.113.9')
  assert.equal(clientIpFrom(mk({})), '127.0.0.1')
})

test('Stage 3A: canonicalizeCacheUrl collapses tracking params & YouTube/X aliases', () => {
  const a = canonicalizeCacheUrl('https://youtu.be/dQw4w9WgXcQ?si=abc123&t=42')
  const b = canonicalizeCacheUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&feature=shared&utm_source=ig')
  const c = canonicalizeCacheUrl('https://m.youtube.com/watch?v=dQw4w9WgXcQ')
  assert.equal(a, b)
  assert.equal(b, c)
  assert.equal(a, 'https://youtube.com/watch?v=dQw4w9WgXcQ')

  const ig1 = canonicalizeCacheUrl('https://www.instagram.com/reel/ABC123/?igsh=xyz999')
  const ig2 = canonicalizeCacheUrl('https://instagram.com/reel/ABC123')
  assert.equal(ig1, ig2)

  const x1 = canonicalizeCacheUrl('https://twitter.com/user/status/12345?s=20&t=abc')
  const x2 = canonicalizeCacheUrl('https://x.com/user/status/12345/')
  assert.equal(x1, x2)
})

test('Stage 3A: Turnstile HMAC session tokens and request verification', async () => {
  const prevSecret = process.env.TURNSTILE_SECRET_KEY
  const prevSession = process.env.TURNSTILE_SESSION_SECRET
  try {
    // Disabled when TURNSTILE_SECRET_KEY is unset
    delete process.env.TURNSTILE_SECRET_KEY
    const bypass = await checkTurnstileRequest({ headers: new Headers() }, '203.0.113.5')
    assert.equal(bypass.ok, true)

    // Enabled: missing token fails
    process.env.TURNSTILE_SECRET_KEY = 'test-secret'
    process.env.TURNSTILE_SESSION_SECRET = 'session-signing-key'
    const missing = await checkTurnstileRequest({ headers: new Headers() }, '203.0.113.5')
    assert.equal(missing.ok, false)

    // Fresh token verified via Siteverify returns Set-Cookie
    const mockFetch = (async () =>
      new Response(JSON.stringify({ success: true }), { status: 200 })) as unknown as typeof fetch
    const fresh = await checkTurnstileRequest(
      { headers: new Headers({ 'x-turnstile-token': 'valid-tok' }) },
      '203.0.113.5',
      mockFetch,
    )
    assert.equal(fresh.ok, true)
    assert.ok(fresh.setCookie?.includes(`${TURNSTILE_COOKIE_NAME}=`))

    // Minted session cookie validates across IPv4/IPv6 roaming, rejects expiry or tamper
    const token = mintSessionToken('203.0.113.5', 1000)
    assert.equal(verifySessionToken(token, '203.0.113.5', 1100), true)
    assert.equal(verifySessionToken(token, '2001:db8::1', 1100), true)
    assert.equal(verifySessionToken(token, '203.0.113.5', 999_999), false)
    assert.equal(verifySessionToken(token + 'tamper', '203.0.113.5', 1100), false)
  } finally {
    if (prevSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY
    else process.env.TURNSTILE_SECRET_KEY = prevSecret
    if (prevSession === undefined) delete process.env.TURNSTILE_SESSION_SECRET
    else process.env.TURNSTILE_SESSION_SECRET = prevSession
  }
})

test('Stage 3B: fallback proxy rotation & credential redaction', () => {
  const prev = process.env.FALLBACK_PROXY_URLS
  try {
    process.env.FALLBACK_PROXY_URLS = 'socks5://user:secret@p1.example:1080, http://user:pw@p2.example:8080'
    const first = pickFallbackProxy()
    const second = pickFallbackProxy(first)
    assert.ok(first)
    assert.ok(second)
    assert.notEqual(first, second)
    assert.equal(redactProxyUrl('socks5://user:secret@p1.example:1080'), 'socks5://p1.example:1080')
    assert.doesNotMatch(redactProxyUrl('socks5://user:secret@p1.example:1080'), /secret/)
  } finally {
    if (prev === undefined) delete process.env.FALLBACK_PROXY_URLS
    else process.env.FALLBACK_PROXY_URLS = prev
  }
})

test('Stage 3B: Python worker IPv6 /64 rotation, PO token args, and match_filter', () => {
  const workerPath = path.join(WEB_ROOT, 'workers', 'ytdlp_worker.py')
  const py = `
import ast, ipaddress, secrets, os
src = open(r"${workerPath}", encoding="utf-8").read()
tree = ast.parse(src)
wanted = {"pick_source_address", "resolve_pot_base_url", "build_extractor_args", "make_match_filter"}
ns = {"ipaddress": ipaddress, "secrets": secrets, "os": os, "socket": __import__("socket")}
for node in tree.body:
    if isinstance(node, ast.FunctionDef) and node.name in wanted:
        exec(compile(ast.Module(body=[node], type_ignores=[]), "<worker>", "exec"), ns)

# IPv6 /64 rotation produces distinct addresses inside the prefix
a1 = ns["pick_source_address"]("2001:db8:abcd:1234::/64")
a2 = ns["pick_source_address"]("2001:db8:abcd:1234::/64")
net = ipaddress.IPv6Network("2001:db8:abcd:1234::/64")
assert ipaddress.IPv6Address(a1) in net
assert ipaddress.IPv6Address(a2) in net
assert a1 != a2
assert ns["pick_source_address"]("") is None
assert ns["pick_source_address"]("not-a-cidr") is None

# PO token extractor_args
assert ns["build_extractor_args"]("") == {}
assert ns["build_extractor_args"]("http://bgutil-pot:4416") == {
    "youtubepot-bgutilhttp": {"base_url": ["http://bgutil-pot:4416"]},
    "youtube": {"player_client": ["default", "mweb"], "fetch_pot": ["auto"]},
}

# match_filter rejects live streams and long videos
mf = ns["make_match_filter"](2700)
assert mf({"is_live": True}) is not None
assert mf({"live_status": "is_upcoming"}) is not None
assert mf({"duration": 3600}) is not None
assert mf({"duration": 600, "is_live": False}) is None
print("PY_OK")
`
  const r = spawnSync('python', ['-B', '-c', py], { encoding: 'utf-8' })
  assert.equal(r.status, 0, `Python worker check failed: ${r.stderr}`)
  assert.match(r.stdout, /PY_OK/)
})
