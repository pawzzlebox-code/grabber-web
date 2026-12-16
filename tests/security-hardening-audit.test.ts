import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  isBlockedIp,
  isContainedRegularFile,
  isUuidV4,
  MEDIA_RESPONSE_SECURITY_HEADERS,
  sanitizeMediaDownloadFilename,
  sanitizePublicError,
  validatePublicUrl,
} from '../lib/security.ts'
import {
  enforceMaxStreamBytes,
  fetchValidatedMediaStream,
  isAllowedMediaContentType,
  StreamProxyError,
} from '../lib/stream-proxy.ts'
import {
  ConcurrencyTracker,
  rateLimitBucketKey,
  SlidingWindowLimiter,
} from '../lib/rate-limit.ts'
import {
  ADMIN_COOKIE_NAME,
  ADMIN_HOST_COOKIE_NAME,
  buildAdminClearCookies,
  buildAdminSetCookie,
  isAdminRequest,
  isValidAdminMutationRequest,
  mintAdminCookieToken,
  verifyAdminPassword,
} from '../lib/admin-auth.ts'
import { checkFeedbackRespectful } from '../lib/moderation.ts'
import {
  AnalyticsStore,
  evaluatePlatformHealth,
  isUserContentRejection,
} from '../lib/analytics.ts'
import {
  isTrustedTwitterCdnUrl,
  parseSyndicationTweetPayload,
} from '../lib/twitter-fast.ts'
import {
  mintStreamToken,
  verifyStreamToken,
} from '../lib/turnstile.ts'

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('CRIT-01 & CRIT-02: Caddy mTLS + trusted_proxies, Cloudflare CIDR firewall, and stateful NDP proxy', () => {
  const certPath = path.join(WEB_ROOT, 'certs/cloudflare-origin-pull-ca.pem')
  assert.equal(fs.existsSync(certPath), true, 'Cloudflare Origin Pull CA PEM must exist')
  const pem = fs.readFileSync(certPath, 'utf-8')
  assert.match(pem, /-----BEGIN CERTIFICATE-----/)

  const caddy = fs.readFileSync(path.join(WEB_ROOT, 'Caddyfile'), 'utf-8')
  assert.match(caddy, /admin off/)
  assert.match(caddy, /trusted_proxies static 173\.245\.48\.0\/20/)
  assert.match(caddy, /2400:cb00::\/32/)
  assert.match(caddy, /client_ip_headers Cf-Connecting-Ip/)
  assert.match(caddy, /client_auth\s*\{[\s\S]*cloudflare-origin-pull-ca\.pem/)
  assert.match(caddy, /header_up Cf-Connecting-Ip \{client_ip\}/)
  assert.match(caddy, /header_up X-Real-Ip \{client_ip\}/)

  const fw = fs.readFileSync(path.join(WEB_ROOT, 'scripts/grabber-firewall.sh'), 'utf-8')
  assert.match(fw, /DOCKER-USER/)
  assert.match(fw, /GRABBER-CF4/)
  assert.match(fw, /GRABBER-CF6/)
  assert.match(fw, /GRABBER-L4-4/)
  assert.match(fw, /GRABBER-L4-6/)
  assert.match(fw, /grabber_ssh4/)
  assert.match(fw, /--hashlimit-srcmask 64 --hashlimit-name grabber_ssh6/)
  assert.match(fw, /--dports 80,443 -j GRABBER-CF4/)
  assert.match(fw, /--dports 80,443 -j GRABBER-CF6/)

  const fwSvc = fs.readFileSync(path.join(WEB_ROOT, 'scripts/grabber-firewall.service'), 'utf-8')
  assert.match(fwSvc, /PartOf=docker\.service/)
  assert.match(fwSvc, /WantedBy=multi-user\.target docker\.service/)

  const ndp = fs.readFileSync(path.join(WEB_ROOT, 'scripts/grabber-ndp-proxy.py'), 'utf-8')
  assert.match(ndp, /"--ctstate",\s*"RELATED,ESTABLISHED"/)
  assert.match(ndp, /"-p",\s*"ipv6-icmp"/)
  assert.match(ndp, /"-D",\s*"FORWARD",\s*"-i",\s*IFACE,\s*"-o",\s*DOCKER_BRIDGE,\s*"-j",\s*"ACCEPT"/)
})

test('CRIT-04: isBlockedIp blocks Teredo, SIIT, RFC 8215 NAT64, and configured self-IPv4/IPv6 ranges', () => {
  const prevSelf4 = process.env.SELF_IPV4
  const prevRot6 = process.env.IPV6_ROTATE_PREFIX
  const prevDoc6 = process.env.DOCKER_IPV6_SUBNET
  try {
    process.env.SELF_IPV4 = '13.140.202.172'
    process.env.IPV6_ROTATE_PREFIX = '2a02:c207:2384:8571::/64'
    process.env.DOCKER_IPV6_SUBNET = '2a02:c207:2384:8571:4000::/80'

    const mustBlock = [
      '2001:0000:4136:e378:8000:63bf:3fff:fdd2', // Teredo
      '2001::1',                                  // Teredo
      '::ffff:0:127.0.0.1',                       // SIIT loopback
      '::ffff:0:169.254.169.254',                 // SIIT cloud metadata
      '64:ff9b:1::10.0.0.1',                      // RFC 8215 local NAT64
      '2001:2::1',                                // Benchmarking IPv6
      '13.140.202.172',                           // VPS SELF_IPV4
      '2a02:c207:2384:8571::1',                   // VPS host IPv6
      '2a02:c207:2384:8571:4000::10',             // grabber-public IPv6
      '2a02:c207:2384:8571:4000::30',             // grabber-caddy IPv6
      '2a02:c207:2384:8571:8000::1',              // AnyIP /65 rotation pool
    ]
    for (const ip of mustBlock) {
      assert.equal(isBlockedIp(ip), true, `Expected ${ip} to be blocked`)
    }

    assert.equal(isBlockedIp('2606:4700:4700::1111'), false)
    assert.equal(isBlockedIp('::ffff:0:93.184.216.34'), false)
  } finally {
    if (prevSelf4 === undefined) delete process.env.SELF_IPV4
    else process.env.SELF_IPV4 = prevSelf4
    if (prevRot6 === undefined) delete process.env.IPV6_ROTATE_PREFIX
    else process.env.IPV6_ROTATE_PREFIX = prevRot6
    if (prevDoc6 === undefined) delete process.env.DOCKER_IPV6_SUBNET
    else process.env.DOCKER_IPV6_SUBNET = prevDoc6
  }
})

test('CRIT-04: validatePublicUrl rejects internal sidecar hostnames & returns verified addresses for socket pinning', async () => {
  const sidecar = await validatePublicUrl('http://bgutil-pot:4416/get_pot', {
    resolver: async () => [{ address: '93.184.216.34' }],
  })
  assert.equal(sidecar.ok, false)

  let resolverCalls = 0
  const ok = await validatePublicUrl('https://video.twimg.com/ext_tw_video/1/clip.mp4', {
    resolver: async () => {
      resolverCalls++
      return [{ address: '104.244.42.65' }]
    },
  })
  assert.equal(ok.ok, true)
  assert.equal(resolverCalls, 1)
  if (ok.ok) {
    assert.deepEqual(ok.addresses, [{ address: '104.244.42.65', family: 4 }])
  }

  // Redirect hop to internal loopback or self-IP is rejected before connect
  await assert.rejects(
    () =>
      fetchValidatedMediaStream({
        url: 'https://video.twimg.com/ext_tw_video/1/clip.mp4',
        resolver: async (host) =>
          host === 'video.twimg.com' ? [{ address: '104.244.42.65' }] : [{ address: '127.0.0.1' }],
        fetchImpl: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://rebind.example/api/internal/health' },
          })) as unknown as typeof fetch,
      }),
    (err: any) => err instanceof StreamProxyError && err.statusCode === 400,
  )

  // Upstream serving image/svg+xml is rejected with 415 even on valid host
  await assert.rejects(
    () =>
      fetchValidatedMediaStream({
        url: 'https://video.twimg.com/ext_tw_video/1/clip.mp4',
        resolver: async () => [{ address: '104.244.42.65' }],
        fetchImpl: (async () =>
          new Response('<svg onload="alert(1)"/>', {
            status: 200,
            headers: { 'content-type': 'image/svg+xml' },
          })) as unknown as typeof fetch,
      }),
    (err: any) => err instanceof StreamProxyError && err.statusCode === 415,
  )
})

test('CRIT-04: Python worker SSRF guard allows bgutil-pot:4416 and blocks loopback:3000, metadata, and self-IPs', () => {
  const workerPath = path.join(WEB_ROOT, 'workers', 'ytdlp_worker.py')
  const py = `
import ast, ipaddress, os, socket
os.environ["SELF_IPV4"] = "13.140.202.172"
os.environ["IPV6_ROTATE_PREFIX"] = "2a02:c207:2384:8571::/64"
os.environ["DOCKER_WEB_IPV6"] = "2a02:c207:2384:8571:4000::10"
src = open(r"${workerPath}", encoding="utf-8").read()
tree = ast.parse(src)
wanted = {"_build_self_networks", "_is_blocked_worker_ip", "install_ssrf_socket_guard"}
ns = {"ipaddress": ipaddress, "os": os, "socket": socket}
for node in tree.body:
    if isinstance(node, ast.FunctionDef) and node.name in wanted:
        exec(compile(ast.Module(body=[node], type_ignores=[]), "<worker>", "exec"), ns)

check = ns["_is_blocked_worker_ip"]
# bgutil-pot sidecar on port 4416 MUST be allowed
assert check("127.0.0.1", 4416) is False
assert check("::1", 4416) is False
assert check("2a02:c207:2384:8571:4000::10", 4416) is False

# Internal health (:3000), cloud metadata, bridge, and self-IPs MUST be blocked
assert check("127.0.0.1", 3000) is True
assert check("::1", 3000) is True
assert check("2a02:c207:2384:8571:4000::10", 3000) is True
assert check("2a02:c207:2384:8571:8000::1", 80) is True
assert check("13.140.202.172", 443) is True
assert check("13.140.202.172", 4416) is True
assert check("169.254.169.254", 80) is True
assert check("172.28.0.3", 80) is True
assert check("::ffff:127.0.0.1", 80) is True
assert check("93.184.216.34", 443) is False
print("PY_SSRF_OK")
`
  const r = spawnSync('python', ['-B', '-c', py], { encoding: 'utf-8' })
  assert.equal(r.status, 0, `Python SSRF guard test failed: ${r.stderr}`)
  assert.match(r.stdout, /PY_SSRF_OK/)
})

test('HIGH-01 & LOW-01: next.config.js disables image optimizer, poweredByHeader, sourceMaps, and NEXT_PUBLIC_BUILD', () => {
  const nextCfg = fs.readFileSync(path.join(WEB_ROOT, 'next.config.js'), 'utf-8')
  assert.match(nextCfg, /unoptimized:\s*true/)
  assert.match(nextCfg, /poweredByHeader:\s*false/)
  assert.match(nextCfg, /productionBrowserSourceMaps:\s*false/)
  assert.doesNotMatch(nextCfg, /NEXT_PUBLIC_BUILD/)

  const caddy = fs.readFileSync(path.join(WEB_ROOT, 'Caddyfile'), 'utf-8')
  assert.match(caddy, /@internal path \/api\/internal\/\* \/api\/internal/)
  assert.match(caddy, /rewrite @internal \/_not-found\?/)
  assert.match(caddy, /@nextImage path \/_next\/image\*/)
  assert.match(caddy, /rewrite @nextImage \/_not-found\?/)
  assert.match(caddy, /respond @nextImage 404/)
})

test('HIGH-02: Caddyfile strips Via/X-Nextjs-Cache and sanitizePublicError is strictly allowlist-only', () => {
  const caddy = fs.readFileSync(path.join(WEB_ROOT, 'Caddyfile'), 'utf-8')
  assert.match(caddy, /-Via/)
  assert.match(caddy, /-X-Nextjs-Cache/)

  // Internal tool / stderr leaks must map to generic clean message
  const leaks = [
    'yt-dlp worker exited code=1 signal=SIGABRT in curl_cffi',
    'bgutil-ytdlp-pot-provider failed connecting to http://[2a02:c207:2384:8571:4000::10]:4416/get_pot',
    'gallery-dl: [instagram][error] KeyError: "xdt_shortcode_media" in /data/state',
    'ffprobe failed on /var/tmp/grabber-photos/job/01.mp4: Invalid data found',
    'Deno panic in /usr/local/bin/deno solver thread',
  ]
  for (const raw of leaks) {
    const clean = sanitizePublicError(raw)
    assert.doesNotMatch(
      clean,
      /yt-dlp|gallery-dl|bgutil|4416|ffprobe|ffmpeg|deno|curl_cffi|SIGABRT|KeyError|\/data|\/var\/tmp|\/usr/i,
      `Leaked internal detail in: ${clean}`,
    )
    assert.equal(clean, 'Could not process this link right now. Please check the URL and try again.')
  }

  // Actionable user messages & photo-engine auto-fallback patterns MUST be preserved
  assert.match(sanitizePublicError('ERROR: Unsupported URL: https://example.com/pic'), /URL is not supported/i)
  assert.match(sanitizePublicError('ERROR: [twitter] 123: No video could be found in this tweet'), /No video could be found/i)
  assert.match(sanitizePublicError('Live streams are not supported.'), /Live streams are not supported/)
  assert.match(sanitizePublicError('Video exceeds the 45-minute duration limit.'), /45-minute duration limit/)
})

test('HIGH-03: /api/stream blocks SVG/HTML/XML XSS, restricts streamToken to *.twimg.com, prevents RFD, and caps chunked streams', async () => {
  // 1. Active MIME types rejected
  for (const badMime of [
    'image/svg+xml',
    'image/svg+xml; charset=utf-8',
    'text/html',
    'application/xhtml+xml',
    'application/xml',
    'text/xml',
    'text/javascript',
    'application/json',
  ]) {
    assert.equal(isAllowedMediaContentType(badMime), false, `Expected ${badMime} to be rejected`)
  }
  assert.equal(isAllowedMediaContentType('video/mp4'), true)
  assert.equal(isAllowedMediaContentType('image/jpeg'), true)
  assert.equal(isAllowedMediaContentType('image/webp'), true)

  // 2. Only https://*.twimg.com URLs can be trusted or signed for /api/stream
  assert.equal(isTrustedTwitterCdnUrl('https://video.twimg.com/amplify_video/1/vid/avc1/720x1280/a.mp4'), true)
  assert.equal(isTrustedTwitterCdnUrl('http://video.twimg.com/a.mp4'), false)
  assert.equal(isTrustedTwitterCdnUrl('https://evil.example/video.twimg.com/payload.svg'), false)
  assert.equal(isTrustedTwitterCdnUrl('https://video.twimg.com:8443/a.mp4'), false)
  assert.equal(isTrustedTwitterCdnUrl('https://user@video.twimg.com/a.mp4'), false)

  const prevSecret = process.env.TURNSTILE_SESSION_SECRET
  try {
    process.env.TURNSTILE_SESSION_SECRET = 'test-high03-secret'
    assert.equal(mintStreamToken('https://evil.example/xss.svg', 1000), '')
    assert.equal(verifyStreamToken('9999999999.fake', 'https://evil.example/xss.svg', 1000), false)
  } finally {
    if (prevSecret === undefined) delete process.env.TURNSTILE_SESSION_SECRET
    else process.env.TURNSTILE_SESSION_SECRET = prevSecret
  }

  // Untrusted variant URL in syndication payload falls back instead of attaching untrusted directUrl
  const untrustedPayload = parseSyndicationTweetPayload({
    id_str: '1234567890',
    text: 'Test',
    mediaDetails: [{
      type: 'video',
      video_info: {
        variants: [{ content_type: 'video/mp4', url: 'https://evil.example/malicious.mp4' }],
      },
    }],
  }, '1234567890', 'https://x.com/i/status/1234567890')
  assert.equal(untrustedPayload, 'fallback_fx')

  // 3. Reflected File Download (?filename=Update.exe) neutralization
  assert.equal(sanitizeMediaDownloadFilename('Update.exe').safeName, 'Update.mp4')
  assert.equal(sanitizeMediaDownloadFilename('../../payload.svg').safeName, 'payload.mp4')
  assert.equal(sanitizeMediaDownloadFilename('clip.webm').safeName, 'clip.webm')
  assert.equal(sanitizeMediaDownloadFilename('').safeName, 'video.mp4')

  // 4. Unbounded chunked stream cap without Content-Length
  const bigStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(600))
    },
  })
  const capped = enforceMaxStreamBytes(bigStream, 1000)!
  const reader = capped.getReader()
  const first = await reader.read()
  assert.equal(first.done, false)
  await assert.rejects(
    () => reader.read(),
    (err: any) => err instanceof StreamProxyError && err.statusCode === 413,
  )

  // 5. Media routes attach sandboxed CSP + nosniff
  assert.equal(MEDIA_RESPONSE_SECURITY_HEADERS['Content-Security-Policy'], "default-src 'none'; sandbox")
  assert.equal(MEDIA_RESPONSE_SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff')
  const streamRouteSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/api/stream/route.ts'), 'utf-8')
  assert.doesNotMatch(streamRouteSrc, /searchParams\.get\('referer'\)/)
  assert.match(streamRouteSrc, /MEDIA_RESPONSE_SECURITY_HEADERS/)
})

test('HIGH-04 & LOW-02: /admin server gating, zero bundle secret leak, SHA-256 constant-time compare, __Host- cookie, and CSRF guard', () => {
  const prevSecret = process.env.ADMIN_SECRET
  const prevOrigin = process.env.PUBLIC_ORIGIN
  const prevEnv = process.env.NODE_ENV
  try {
    process.env.ADMIN_SECRET = '24-byte-prod-admin-key!!'
    process.env.PUBLIC_ORIGIN = 'https://downloadanyvideo.click'

    // Constant-time SHA-256 verification works across mismatched lengths without throwing
    assert.equal(verifyAdminPassword('x'), false)
    assert.equal(verifyAdminPassword('x'.repeat(10_000)), false)
    assert.equal(verifyAdminPassword('24-byte-prod-admin-key!!'), true)

    // Production uses __Host-grabber_admin with Secure + SameSite=Strict + Path=/
    ;(process.env as any).NODE_ENV = 'production'
    const prodCookie = buildAdminSetCookie()
    assert.ok(prodCookie.startsWith(`${ADMIN_HOST_COOKIE_NAME}=`))
    assert.match(prodCookie, /Path=\//)
    assert.match(prodCookie, /HttpOnly/)
    assert.match(prodCookie, /SameSite=Strict/)
    assert.match(prodCookie, /Secure/)

    const clearCookies = buildAdminClearCookies()
    assert.equal(clearCookies.length, 2)
    assert.ok(clearCookies.some(c => c.startsWith(`${ADMIN_HOST_COOKIE_NAME}=;`) && c.includes('Max-Age=0')))
    assert.ok(clearCookies.some(c => c.startsWith(`${ADMIN_COOKIE_NAME}=;`) && c.includes('Max-Age=0')))

    const tok = mintAdminCookieToken()
    assert.equal(isAdminRequest({ headers: new Headers({ cookie: `${ADMIN_HOST_COOKIE_NAME}=${tok}` }) }), true)
    assert.equal(isAdminRequest({ headers: new Headers({ cookie: `${ADMIN_COOKIE_NAME}=${tok}` }) }), true)

    // CSRF mutation guard
    assert.equal(
      isValidAdminMutationRequest({
        headers: new Headers({ origin: 'https://downloadanyvideo.click', 'sec-fetch-site': 'same-origin' }),
      }),
      true,
    )
    assert.equal(
      isValidAdminMutationRequest({
        headers: new Headers({ origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }),
      }),
      false,
    )
    assert.equal(
      isValidAdminMutationRequest({
        headers: new Headers({ origin: 'https://evil.example' }),
      }),
      false,
    )
    assert.equal(
      isValidAdminMutationRequest({
        headers: new Headers({}),
      }),
      false,
    )
  } finally {
    ;(process.env as any).NODE_ENV = prevEnv
    if (prevSecret === undefined) delete process.env.ADMIN_SECRET
    else process.env.ADMIN_SECRET = prevSecret
    if (prevOrigin === undefined) delete process.env.PUBLIC_ORIGIN
    else process.env.PUBLIC_ORIGIN = prevOrigin
  }

  // Client bundle files must NEVER contain literal ADMIN_SECRET or .env.public,
  // and Server Component page.tsx must NOT directly import AdminDashboard (prevents
  // Next.js App Router from shipping AdminDashboard in unauthenticated /admin HTML).
  const loginSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/admin/AdminLoginForm.tsx'), 'utf-8')
  const gateSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/admin/AdminClientGate.tsx'), 'utf-8')
  const dashSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/admin/AdminDashboard.tsx'), 'utf-8')
  const pageSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/admin/page.tsx'), 'utf-8')
  assert.doesNotMatch(loginSrc, /ADMIN_SECRET|\.env\.public/)
  assert.doesNotMatch(gateSrc, /ADMIN_SECRET|\.env\.public/)
  assert.doesNotMatch(dashSrc, /ADMIN_SECRET|\.env\.public/)
  assert.doesNotMatch(pageSrc, /AdminDashboard/)
  assert.match(gateSrc, /'use client'/)
  assert.match(gateSrc, /lazy\(\(\)\s*=>\s*import\('\.\/AdminDashboard'\)\)/)
  assert.match(pageSrc, /export const dynamic = 'force-dynamic'/)
  assert.match(pageSrc, /isAdminRequest/)
  assert.match(dashSrc, /isSafeHttpUrl/)
})

test('HIGH-05: /api/status resists user-404 poisoning, errorReasons resists prototype collision, and resolved reports evict first', () => {
  const store = new AnalyticsStore(null)
  const t = Date.parse('2026-12-16T15:00:00Z')

  // 1. User content rejections (404, private, unsupported, live stream, duration cap) must NOT degrade platform health
  const userErrors = [
    'This video is unavailable or has been removed.',
    'This content is private or requires a login and cannot be downloaded.',
    'This URL is not supported.',
    'Channel and playlist URLs are not supported. Please paste a link to a specific video.',
    'Live streams are not supported.',
    'Video exceeds the 45-minute duration limit.',
  ]
  for (const reason of userErrors) {
    assert.equal(isUserContentRejection(reason), true, `Expected ${reason} to be classified as user content rejection`)
    store.recordEvent('error', { url: 'https://www.youtube.com/watch?v=deleted404', errorReason: reason, now: t })
  }
  let sum = store.summary(t)
  assert.equal(sum.today.error, userErrors.length) // still visible to admin!
  assert.equal(
    evaluatePlatformHealth('youtube', sum.recentOutcomes, sum.today.bySite, sum.last7d.bySite, false, false),
    'operational',
  )

  // 2. Real upstream/system failures (429 / rate-limit / worker failure) STILL immediately trip degraded after 2 failures
  store.recordEvent('error', { url: 'https://www.youtube.com/watch?v=real1', errorReason: 'This video is temporarily rate-limited upstream.', now: t })
  store.recordEvent('error', { url: 'https://www.youtube.com/watch?v=real2', errorReason: 'Could not process this link right now.', now: t })
  sum = store.summary(t)
  assert.equal(
    evaluatePlatformHealth('youtube', sum.recentOutcomes, sum.today.bySite, sum.last7d.bySite, false, false),
    'degraded',
  )

  // 3. Object.prototype keys in errorReason must never corrupt numeric counts into NaN / string functions
  for (const protoKey of ['toString', 'valueOf', 'constructor', '__proto__', 'hasOwnProperty']) {
    store.recordEvent('error', { url: 'https://x.com/i/status/1', errorReason: protoKey, now: t })
  }
  sum = store.summary(t)
  for (const entry of sum.topErrors) {
    assert.equal(typeof entry.count, 'number')
    assert.ok(Number.isFinite(entry.count) && entry.count >= 1)
  }

  // 4. Bug report eviction drops resolved reports before open reports at MAX_BUG_REPORTS (200)
  const rStore = new AnalyticsStore(null)
  const firstResolved = rStore.addBugReport({ note: 'Old resolved issue' })
  rStore.setBugReportStatus(firstResolved.id, 'resolved')
  const openIds: string[] = []
  for (let i = 0; i < 200; i++) {
    openIds.push(rStore.addBugReport({ note: `Open report ${i}` }).id)
  }
  assert.equal(rStore.listBugReports().length, 200)
  assert.equal(rStore.listBugReports().some(r => r.id === firstResolved.id), false)
  assert.equal(rStore.summary(t).openReports, 200)

  // 5. /api/telemetry & /api/report enforce Turnstile + checkFeedbackRespectful
  const telSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/api/telemetry/route.ts'), 'utf-8')
  const repSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/api/report/route.ts'), 'utf-8')
  const modalSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/components/BugReportModal.tsx'), 'utf-8')
  assert.match(telSrc, /hasTurnstileCredential/)
  assert.match(telSrc, /checkTurnstileRequest/)
  assert.match(telSrc, /checkFeedbackRespectful/)
  assert.match(repSrc, /hasTurnstileCredential/)
  assert.match(repSrc, /checkTurnstileRequest/)
  assert.match(modalSrc, /ensureTurnstileSession/)

  // 6. URL moderation MUST catch profanity/slurs inside http(s):// URLs (plain, percent-encoded,
  // and symbol-leet) without false-positiving on random base64/numeric video IDs.
  for (const toxicUrl of [
    'https://evil.example/fuck-you-kys',
    'https://fuckyou.bitch.example/%6E%69%67%67%65%72',
    'https://evil.example/f@ck-sh!t',
    'Check this link https://stupid-idiot-trash.example/kill-yourself',
  ]) {
    assert.equal(checkFeedbackRespectful(toxicUrl).ok, false, `Expected toxic URL "${toxicUrl}" to be rejected`)
  }
  for (const cleanMediaUrl of [
    'https://www.youtube.com/watch?v=5p1c_f4g_k1k3',
    'https://x.com/null7XbT/status/2133147577491308668',
    'https://www.instagram.com/p/C9ABCDEF123/',
  ]) {
    assert.equal(checkFeedbackRespectful(cleanMediaUrl).ok, true, `Expected valid media URL "${cleanMediaUrl}" to pass`)
  }
})

test('HIGH-06: IPv6 /64 subnet rotation shares a single rate-limit & concurrency bucket', () => {
  assert.equal(rateLimitBucketKey('2a02:c207:2384:8571::1'), '2a02:c207:2384:8571::/64')
  assert.equal(rateLimitBucketKey('2a02:c207:2384:8571:8000:dead:beef:9999'), '2a02:c207:2384:8571::/64')
  assert.equal(rateLimitBucketKey('::ffff:203.0.113.42'), '203.0.113.42')
  assert.equal(rateLimitBucketKey('203.0.113.42'), '203.0.113.42')

  const lim = new SlidingWindowLimiter({ maxRequests: 2, windowMs: 60_000 })
  assert.equal(lim.check('2001:db8:abcd:0012::1', 1000).allowed, true)
  assert.equal(lim.check('2001:db8:abcd:12:9999:8888:7777:6666', 2000).allowed, true)
  // 3rd address in the same /64 MUST be rate-limited!
  assert.equal(lim.check('2001:db8:abcd:12:aaaa::bbbb', 3000).allowed, false)
  // Prefixed key (`verify:<ipv6>`) also buckets by /64
  assert.equal(lim.check('verify:2001:db8:abcd:12::1', 1000).allowed, true)
  assert.equal(lim.check('verify:2001:db8:abcd:12::2', 1000).allowed, true)
  assert.equal(lim.check('verify:2001:db8:abcd:12::3', 1000).allowed, false)
  // Different /64 is unaffected
  assert.equal(lim.check('2001:db8:abcd:0013::1', 3000).allowed, true)

  const tracker = new ConcurrencyTracker(2)
  assert.equal(tracker.tryAcquire('2001:db8:1111:2222::1', 'j1'), true)
  assert.equal(tracker.tryAcquire('2001:db8:1111:2222:dead::2', 'j2'), true)
  assert.equal(tracker.tryAcquire('2001:db8:1111:2222:beef::3', 'j3'), false)
  assert.equal(tracker.activeFor('2001:db8:1111:2222::999'), 2)
  tracker.release('j1')
  assert.equal(tracker.activeFor('2001:db8:1111:2222::1'), 1)
})

test('MED-02: isUuidV4 and isContainedRegularFile block traversal, symlinks, and non-UUID job IDs', () => {
  assert.equal(isUuidV4('550e8400-e29b-41d4-a716-446655440000'), true)
  assert.equal(isUuidV4('../550e8400-e29b-41d4-a716-446655440000'), false)
  assert.equal(isUuidV4('550e8400-e29b-11d4-a716-446655440000'), false) // v1 not v4
  assert.equal(isUuidV4(''), false)
  assert.equal(isUuidV4(null), false)

  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'grabber-med02-'))
  const jobDir = path.join(baseTmp, 'job')
  const outsideFile = path.join(baseTmp, 'secret.txt')
  const insideFile = path.join(jobDir, 'photo.jpg')
  try {
    fs.mkdirSync(jobDir, { recursive: true })
    fs.writeFileSync(outsideFile, 'secret')
    fs.writeFileSync(insideFile, 'image-bytes')

    assert.equal(isContainedRegularFile(insideFile, jobDir), true)
    assert.equal(isContainedRegularFile(outsideFile, jobDir), false)
    assert.equal(isContainedRegularFile(path.join(jobDir, '..', 'secret.txt'), jobDir), false)
    assert.equal(isContainedRegularFile(jobDir, jobDir), false)

    const linkPath = path.join(jobDir, 'escape.jpg')
    let symlinkCreated = false
    try {
      fs.symlinkSync(outsideFile, linkPath)
      symlinkCreated = true
    } catch {
      // Windows without Developer Mode may disallow unprivileged symlinks
    }
    if (symlinkCreated) {
      assert.equal(isContainedRegularFile(linkPath, jobDir), false)
    }
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true })
  }

  const photosIdRoute = fs.readFileSync(path.join(WEB_ROOT, 'app/api/photos/[id]/route.ts'), 'utf-8')
  assert.match(photosIdRoute, /cancelLimiter\.check/)
  assert.match(photosIdRoute, /isUuidV4/)

  const photosLib = fs.readFileSync(path.join(WEB_ROOT, 'lib/photos.ts'), 'utf-8')
  const photoFileRoute = fs.readFileSync(path.join(WEB_ROOT, 'app/api/photos/[id]/file/[index]/route.ts'), 'utf-8')
  assert.match(photosLib, /ALLOWED_PHOTO_JOB_EXTS/)
  assert.doesNotMatch(photosLib, /'\.svg'|'\.html'|'\.exe'/)
  assert.match(photoFileRoute, /ALLOWED_PHOTO_JOB_EXTS/)
  assert.match(photoFileRoute, /sanitizeMediaDownloadFilename/)
})

test('MED-01, MED-03, MED-04, MED-05 & LOW-03: CSP/COOP/CORP headers, supply-chain pinning, NoNewPrivs, robots.txt, and /run stamp', () => {
  const caddy = fs.readFileSync(path.join(WEB_ROOT, 'Caddyfile'), 'utf-8')
  assert.match(caddy, /Content-Security-Policy "default-src 'self'/)
  assert.match(caddy, /worker-src 'self' blob:/)
  assert.match(caddy, /https:\/\/challenges\.cloudflare\.com/)
  assert.match(caddy, /https:\/\/static\.cloudflareinsights\.com/)
  assert.match(caddy, /https:\/\/cloudflareinsights\.com/)
  assert.match(caddy, /https:\/\/video\.twimg\.com/)
  assert.match(caddy, /Cross-Origin-Opener-Policy "same-origin"/)
  assert.match(caddy, /Cross-Origin-Resource-Policy "same-origin"/)
  assert.match(caddy, /X-Permitted-Cross-Domain-Policies "none"/)
  assert.match(caddy, /Strict-Transport-Security "max-age=31536000; includeSubDomains; preload"/)
  assert.doesNotMatch(caddy, /Cross-Origin-Embedder-Policy/)

  const dockerfile = fs.readFileSync(path.join(WEB_ROOT, 'Dockerfile'), 'utf-8')
  assert.doesNotMatch(dockerfile, /deno\.land\/install\.sh\s*\|\s*sh/)
  assert.match(dockerfile, /FROM denoland\/deno:bin-2\.9\.9@sha256:/)

  const compose = fs.readFileSync(path.join(WEB_ROOT, 'docker-compose.public.yml'), 'utf-8')
  assert.doesNotMatch(compose, /bgutil-ytdlp-pot-provider:latest/)
  assert.match(compose, /bgutil-ytdlp-pot-provider@sha256:/)
  assert.match(compose, /no-new-privileges:true/)
  assert.match(compose, /\$\{WEB_MEM_LIMIT:-5g\}/)
  assert.match(compose, /\$\{WEB_PIDS_LIMIT:-384\}/)

  const entrypoint = fs.readFileSync(path.join(WEB_ROOT, 'scripts/docker-entrypoint.sh'), 'utf-8')
  assert.match(entrypoint, /--no-new-privs/)
  assert.match(entrypoint, /GRABBER_EGRESS4/)
  assert.match(entrypoint, /GRABBER_EGRESS6/)
  assert.match(entrypoint, /::\/128/)
  assert.match(entrypoint, /::ffff:0:0:0\/96/)
  assert.match(entrypoint, /64:ff9b::\/96/)
  assert.match(entrypoint, /2002::\/16/)

  const robots = fs.readFileSync(path.join(WEB_ROOT, 'public/robots.txt'), 'utf-8')
  assert.match(robots, /^Allow: \/$/m)
  assert.match(robots, /^Disallow: \/admin$/m)
  assert.match(robots, /^Disallow: \/api\/$/m)

  const healthAlert = fs.readFileSync(path.join(WEB_ROOT, 'scripts/health-alert.sh'), 'utf-8')
  assert.doesNotMatch(healthAlert, /STAMP_FILE="\/tmp\//)
  assert.match(healthAlert, /\/run\/grabber-health/)
})
