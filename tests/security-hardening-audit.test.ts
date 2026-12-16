import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import vm from 'node:vm'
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
  authorizeAdminRequest,
  buildAdminClearCookies,
  buildAdminSetCookie,
  isAdminRequest,
  isCfAccessConfigured,
  isValidAdminMutationRequest,
  mintAdminCookieToken,
  normalizeCfAccessTeamDomain,
  resetCfAccessJwksCache,
  verifyAdminPassword,
  verifyCfAccessJwt,
  verifyCfAccessRequest,
} from '../lib/admin-auth.ts'
import { ADMIN_DASHBOARD_SCRIPT, ADMIN_LOGIN_SCRIPT } from '../lib/admin-ui.ts'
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

  // Zero client components may exist in app/admin/ (eliminates Webpack async
  // chunk enumeration of admin UI in .next/static/ & webpack-*.js); interactive
  // controller JS lives in server-only lib/admin-ui.ts served via /api/admin/ui.
  for (const removedClientFile of [
    'app/admin/AdminLoginForm.tsx',
    'app/admin/AdminClientGate.tsx',
    'app/admin/AdminDashboard.tsx',
  ]) {
    assert.equal(
      fs.existsSync(path.join(WEB_ROOT, removedClientFile)),
      false,
      `Expected ${removedClientFile} to be removed from Webpack client graph`,
    )
  }
  const pageSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/admin/page.tsx'), 'utf-8')
  const uiLibSrc = fs.readFileSync(path.join(WEB_ROOT, 'lib/admin-ui.ts'), 'utf-8')
  const uiRouteSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/api/admin/ui/route.ts'), 'utf-8')
  const statsRouteSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/api/admin/stats/route.ts'), 'utf-8')
  assert.doesNotMatch(pageSrc, /'use client'|"use client"|ADMIN_SECRET|\.env\.public/)
  assert.doesNotMatch(uiLibSrc, /'use client'|"use client"|ADMIN_SECRET|\.env\.public|nodeVersion/)
  assert.doesNotMatch(statsRouteSrc, /nodeVersion|process\.version/)
  assert.match(pageSrc, /export const dynamic = 'force-dynamic'/)
  assert.match(pageSrc, /verifyCfAccessRequest/)
  assert.match(pageSrc, /isAdminRequest/)
  assert.match(uiRouteSrc, /authorizeAdminRequest/)
  assert.match(uiLibSrc, /isSafeHttpUrl/)
  // Both served scripts must parse cleanly with zero syntax errors
  assert.doesNotThrow(() => new vm.Script(ADMIN_LOGIN_SCRIPT))
  assert.doesNotThrow(() => new vm.Script(ADMIN_DASHBOARD_SCRIPT))
  assert.doesNotMatch(ADMIN_LOGIN_SCRIPT, /Grabber Admin|\/api\/admin\/stats|\/api\/admin\/actions|\/api\/admin\/reports/)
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
  assert.doesNotMatch(robots, /\/admin|\/api/i)
  for (const aiBot of ['GPTBot', 'ChatGPT-User', 'CCBot', 'anthropic-ai', 'ClaudeBot', 'Google-Extended', 'Bytespider']) {
    assert.ok(robots.includes(`User-agent: ${aiBot}`), `Expected robots.txt to retain AI block for ${aiBot}`)
  }
  assert.match(caddy, /@noindexPaths path \/admin\* \/api \/api\/\*/)
  assert.match(caddy, /header @noindexPaths >X-Robots-Tag "noindex, nofollow"/)
  assert.match(caddy, /@hiddenStaticChunks path \/_next\/static\/chunks\/app\/admin\/\* \/_next\/static\/chunks\/app\/api\/\*/)

  const healthAlert = fs.readFileSync(path.join(WEB_ROOT, 'scripts/health-alert.sh'), 'utf-8')
  assert.doesNotMatch(healthAlert, /STAMP_FILE="\/tmp\//)
  assert.match(healthAlert, /\/run\/grabber-health/)
})

test('RECON-01: .next/static build artifacts leak zero admin strings, route maps, or schemas, and admin-ui DOM prevents XSS', () => {
  const nextCfg = fs.readFileSync(path.join(WEB_ROOT, 'next.config.js'), 'utf-8')
  assert.match(nextCfg, /clientRouterFilter:\s*false/)

  const adminPageSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/admin/page.tsx'), 'utf-8')
  // External controller script must be hoistable `async` (never `defer`, which triggers React #418 hydration reset)
  assert.doesNotMatch(adminPageSrc, /<script[^>]*\bdefer\b/)
  assert.match(adminPageSrc, /<script src="\/api\/admin\/ui\?v=auth" async \/>/)
  assert.match(adminPageSrc, /<script src="\/api\/admin\/ui\?v=app" async \/>/)
  // `#adm-err` must not combine `hidden` with static `flex` class (Tailwind `.flex` overrides `[hidden]`)
  assert.doesNotMatch(adminPageSrc, /id="adm-err"[^>]*className="[^"]*\bflex\b/)
  assert.match(adminPageSrc, /id="adm-err"[^>]*className="hidden\b/)

  const adminAuthRouteSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/api/admin/auth/route.ts'), 'utf-8')
  const deleteIdx = adminAuthRouteSrc.indexOf('export async function DELETE')
  assert.ok(deleteIdx > 0 && adminAuthRouteSrc.slice(deleteIdx).includes('isAdminConfigured()'))

  const staticDir = path.join(WEB_ROOT, '.next', 'static')
  if (fs.existsSync(staticDir)) {
    const walk = (dir: string): string[] => {
      const out: string[] = []
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) out.push(...walk(full))
        else out.push(full)
      }
      return out
    }
    const forbiddenContent = /Grabber Admin|\/api\/admin|AdminDashboard|AdminLoginForm|AdminClientGate|activeVideoJobs|activePhotoJobs|diskFreeBytes|nodeVersion|clear-activity|clear-temp|clear-cache|adm-login-form|adm-secret|__routerFilter(?:Static|Dynamic):\{/
    const forbiddenRelPath = /(?:^|[\\/])(?:admin|api|internal)(?:[\\/]|$)/i
    const files = walk(staticDir)
    assert.ok(files.length > 0, 'Expected .next/static to contain client assets')
    for (const f of files) {
      const rel = path.relative(staticDir, f)
      assert.doesNotMatch(rel, forbiddenRelPath, `Hidden route path stub leaked into .next/static filename: ${rel}`)
      const text = fs.readFileSync(f, 'utf-8')
      assert.doesNotMatch(text, forbiddenContent, `Admin symbol or route filter leaked into public static asset: ${rel}`)
    }
  }

  // Execute ADMIN_DASHBOARD_SCRIPT in an isolated DOM mock with malicious XSS URLs & notes
  type MockNode = {
    tag: string
    id?: string
    className: string
    textContent: string
    hidden: boolean
    disabled?: boolean
    value?: string
    href?: string
    target?: string
    rel?: string
    title?: string
    type?: string
    style: Record<string, string>
    attrs: Record<string, string>
    children: MockNode[]
    listeners: Record<string, Array<(e?: any) => void>>
    appendChild: (c: MockNode) => MockNode
    setAttribute: (k: string, v: string) => void
    getAttribute: (k: string) => string | null
    addEventListener: (ev: string, fn: (e?: any) => void) => void
    classList: { add: (c: string) => void; remove: (c: string) => void }
  }
  const byId = new Map<string, MockNode>()
  const allNodes: MockNode[] = []
  const makeNode = (tag: string, id?: string, attrs: Record<string, string> = {}): MockNode => {
    const node: MockNode = {
      tag,
      id,
      className: '',
      textContent: '',
      hidden: false,
      style: {},
      attrs: { ...attrs },
      children: [],
      listeners: {},
      appendChild(c) {
        this.children.push(c)
        return c
      },
      setAttribute(k, v) {
        this.attrs[k] = v
      },
      getAttribute(k) {
        return k in this.attrs ? this.attrs[k] : null
      },
      addEventListener(ev, fn) {
        ;(this.listeners[ev] ||= []).push(fn)
      },
      classList: {
        add(c) {
          if (!node.className.split(/\s+/).includes(c)) node.className = `${node.className} ${c}`.trim()
        },
        remove(c) {
          node.className = node.className.split(/\s+/).filter((x) => x && x !== c).join(' ')
        },
      },
    }
    if (id) byId.set(id, node)
    allNodes.push(node)
    return node
  }

  for (const id of [
    'adm-note', 'adm-refresh', 'adm-refresh-icon', 'adm-logout',
    'kpi-info', 'kpi-video', 'kpi-photo', 'kpi-error', 'kpi-success',
    'adm-sys-section', 'sys-meta', 'sys-jobs', 'sys-info-pool', 'sys-dl-pool', 'sys-disk',
    'plat-heading', 'plat-rows', 'top-errors',
    'act-summary', 'act-err-btn', 'act-clear', 'act-list',
    'rep-summary', 'rep-list',
    'maint-toggle', 'maint-input', 'maint-save', 'act-reclaim-temp', 'act-flush-cache',
  ]) {
    makeNode('div', id)
  }
  makeNode('button', undefined, { 'data-win': 'today' })
  makeNode('button', undefined, { 'data-act-filter': 'all' })
  makeNode('button', undefined, { 'data-rep-filter': 'open' })

  const mockStatsPayload = {
    analytics: {
      today: {
        info: 12,
        download: 8,
        direct: 2,
        photo: 1,
        error: 1,
        bySite: {
          youtube: { ok: 4, err: 1 },
          x: { ok: 5, err: 0 },
          instagram: { ok: 1, err: 0 },
          tiktok: { ok: 1, err: 0 },
          other: { ok: 0, err: 0 },
        },
      },
      topErrors: [{ reason: 'Rate limited / 429', count: 1 }],
      openReports: 1,
      totalReports: 1,
      maintenance: { enabled: false, message: 'Scheduled check' },
    },
    reports: [
      {
        id: 'deadbeef01',
        createdAt: Date.now() - 5000,
        status: 'open',
        kind: 'bug',
        note: '<img src=x onerror=alert(1)>',
        url: 'javascript:alert(document.cookie)',
      },
    ],
    activity: [
      {
        id: 'act1',
        at: Date.now() - 2000,
        kind: 'download',
        stage: 'download',
        platform: 'x',
        ok: true,
        url: 'https://x.com/i/status/123',
        detail: '1080p',
        ms: 245,
      },
      {
        id: 'act2',
        at: Date.now() - 1000,
        kind: 'error',
        stage: 'info',
        platform: 'other',
        ok: false,
        url: 'data:text/html,<script>alert(1)</script>',
        detail: 'Rejected',
      },
    ],
    system: {
      activeVideoJobs: 1,
      activePhotoJobs: 0,
      pools: {
        info: { size: 3, ready: 3, busy: 1, queued: 0, maxQueue: 30 },
        download: { size: 3, ready: 3, busy: 0, queued: 0, maxQueue: 20 },
      },
      tempBytes: 1_500_000,
      diskFreeBytes: 30_000_000_000,
      diskTotalBytes: 40_000_000_000,
      rssBytes: 120_000_000,
      heapUsedBytes: 60_000_000,
      uptimeSec: 3660,
    },
  }

  let statsFetched = false
  const sandbox = {
    document: {
      readyState: 'complete',
      getElementById: (id: string) => byId.get(id) || null,
      createElement: (tag: string) => makeNode(tag),
      createElementNS: (_ns: string, tag: string) => makeNode(tag),
      createTextNode: (txt: string) => makeNode('#text', undefined, { text: txt }),
      querySelectorAll: (sel: string) => {
        const attr = sel.replace(/^\[|\]$/g, '')
        return allNodes.filter((n) => attr in n.attrs)
      },
      addEventListener: () => {},
    },
    window: { location: { reload: () => {} } },
    fetch: async (url: string) => {
      if (url === '/api/admin/stats') {
        statsFetched = true
        return { status: 200, ok: true, json: async () => mockStatsPayload }
      }
      return { status: 200, ok: true, json: async () => ({ ok: true }) }
    },
    setInterval: () => 1,
    setTimeout: () => 1,
    clearTimeout: () => {},
  }

  vm.runInNewContext(ADMIN_DASHBOARD_SCRIPT, sandbox)
  return new Promise<void>((resolve, reject) => {
    setImmediate(() => {
      try {
        assert.equal(statsFetched, true)
        assert.equal(byId.get('kpi-info')?.textContent, '12')
        assert.equal(byId.get('kpi-video')?.textContent, '8')
        assert.equal(byId.get('kpi-error')?.textContent, '1')
        assert.equal(byId.get('sys-meta')?.textContent, 'Uptime 1h 1m \u00b7 RSS 120.0 MB')
        assert.doesNotMatch(byId.get('sys-meta')?.textContent || '', /v\d+\.\d+/)

        // Verify zero `<a>` elements were created with `javascript:` or `data:` href!
        const anchors = allNodes.filter((n) => n.tag === 'a')
        assert.equal(anchors.length, 1)
        assert.equal(anchors[0].href, 'https://x.com/i/status/123')
        assert.equal(anchors[0].rel, 'noopener noreferrer')
        resolve()
      } catch (err) {
        reject(err)
      }
    })
  })
})

test('RECON-03: Origin-side Cloudflare Access RS256 JWT verification enforces JWKS signature, claims, meta-token rejection, rotation cooldown, and fail-closed config', async () => {
  resetCfAccessJwksCache()
  const team = 'twilight-leaf-3797.cloudflareaccess.com'
  const aud = 'ee45bfc9ad33811690e995b8c5e841ad9c72c00e11c24ee204a6b55d5a28f042'

  assert.equal(normalizeCfAccessTeamDomain('twilight-leaf-3797'), team)
  assert.equal(normalizeCfAccessTeamDomain('https://twilight-leaf-3797.cloudflareaccess.com/'), team)
  assert.equal(normalizeCfAccessTeamDomain('https://evil.example/cdn-cgi'), null)
  assert.equal(normalizeCfAccessTeamDomain('127.0.0.1:3000'), null)

  const kp1 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const kp2 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const wrongKp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk1 = kp1.publicKey.export({ format: 'jwk' }) as JsonWebKey
  const jwk2 = kp2.publicKey.export({ format: 'jwk' }) as JsonWebKey

  const signJwt = (
    header: Record<string, unknown>,
    payload: Record<string, unknown>,
    privKey: crypto.KeyObject = kp1.privateKey,
  ) => {
    const h = Buffer.from(JSON.stringify(header)).toString('base64url')
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url')
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`, 'utf-8'), privKey).toString('base64url')
    return `${h}.${p}.${sig}`
  }

  let activeKeys = [{ kid: 'kid_primary_01', kty: 'RSA', alg: 'RS256', use: 'sig', n: jwk1.n, e: jwk1.e }]
  let fetchCount = 0
  const mockFetcher = (async (url: string | URL | Request) => {
    fetchCount++
    assert.equal(String(url), `https://${team}/cdn-cgi/access/certs`)
    return new Response(JSON.stringify({ keys: activeKeys }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const baseNow = 1_800_000_000
  const validPayload = {
    type: 'app',
    iss: `https://${team}`,
    aud: [aud],
    sub: 'user-uuid-1234',
    email: 'owner@example.com',
    iat: baseNow - 60,
    nbf: baseNow - 60,
    exp: baseNow + 3600,
  }
  const goodToken = signJwt({ alg: 'RS256', kid: 'kid_primary_01', typ: 'JWT' }, validPayload)

  // 1. Concurrent cold verifications deduplicate JWKS fetch & succeed
  const coldResults = await Promise.all(
    Array.from({ length: 5 }, () =>
      verifyCfAccessJwt(goodToken, { teamDomain: team, aud, nowSec: baseNow, jwksFetcher: mockFetcher }),
    ),
  )
  assert.deepEqual(coldResults, [true, true, true, true, true])
  assert.equal(fetchCount, 1)

  // String `aud` claim (not array) and service-token `common_name` (empty sub) also pass
  const svcToken = signJwt(
    { alg: 'RS256', kid: 'kid_primary_01' },
    {
      type: 'app',
      iss: `https://${team}`,
      aud,
      sub: '',
      common_name: 'ci-service-token',
      iat: baseNow,
      nbf: baseNow,
      exp: baseNow + 600,
    },
  )
  assert.equal(
    await verifyCfAccessJwt(svcToken, { teamDomain: team, aud, nowSec: baseNow, jwksFetcher: mockFetcher }),
    true,
  )
  assert.equal(fetchCount, 1) // cached!

  // 2. Rejects Cloudflare Access login-redirect metadata JWT (`type: 'meta', auth_status: 'NONE'`)
  // even when validly signed by the exact same RS256 private key, `kid`, `iss`, and `aud`!
  const metaToken = signJwt(
    { alg: 'RS256', kid: 'kid_primary_01' },
    { ...validPayload, type: 'meta', auth_status: 'NONE' },
  )
  assert.equal(
    await verifyCfAccessJwt(metaToken, { teamDomain: team, aud, nowSec: baseNow, jwksFetcher: mockFetcher }),
    false,
  )

  // 3. Rejects alg:none, HS256 confusion, wrong RSA key, tampered payload, expired exp, future nbf, wrong iss, wrong aud
  const unsignedNone = `${Buffer.from('{"alg":"none","kid":"kid_primary_01"}').toString('base64url')}.${Buffer.from(JSON.stringify(validPayload)).toString('base64url')}.sig`
  assert.equal(
    await verifyCfAccessJwt(unsignedNone, { teamDomain: team, aud, nowSec: baseNow, jwksFetcher: mockFetcher }),
    false,
  )

  const wrongKeyTok = signJwt({ alg: 'RS256', kid: 'kid_primary_01' }, validPayload, wrongKp.privateKey)
  assert.equal(
    await verifyCfAccessJwt(wrongKeyTok, { teamDomain: team, aud, nowSec: baseNow, jwksFetcher: mockFetcher }),
    false,
  )

  const [gH, , gS] = goodToken.split('.')
  const tamperedPayloadB64 = Buffer.from(JSON.stringify({ ...validPayload, email: 'attacker@evil.example' })).toString('base64url')
  assert.equal(
    await verifyCfAccessJwt(`${gH}.${tamperedPayloadB64}.${gS}`, { teamDomain: team, aud, nowSec: baseNow, jwksFetcher: mockFetcher }),
    false,
  )

  // Boundary exp === nowSec must be rejected
  assert.equal(
    await verifyCfAccessJwt(goodToken, { teamDomain: team, aud, nowSec: baseNow + 3600, jwksFetcher: mockFetcher }),
    false,
  )
  // Future nbf beyond 30s clock skew must be rejected
  const futureNbfTok = signJwt({ alg: 'RS256', kid: 'kid_primary_01' }, { ...validPayload, nbf: baseNow + 60 })
  assert.equal(
    await verifyCfAccessJwt(futureNbfTok, { teamDomain: team, aud, nowSec: baseNow, jwksFetcher: mockFetcher }),
    false,
  )
  // Wrong iss / wrong aud rejected
  const badIssTok = signJwt({ alg: 'RS256', kid: 'kid_primary_01' }, { ...validPayload, iss: 'https://other.cloudflareaccess.com' })
  const badAudTok = signJwt({ alg: 'RS256', kid: 'kid_primary_01' }, { ...validPayload, aud: ['deadbeef'] })
  assert.equal(
    await verifyCfAccessJwt(badIssTok, { teamDomain: team, aud, nowSec: baseNow, jwksFetcher: mockFetcher }),
    false,
  )
  assert.equal(
    await verifyCfAccessJwt(badAudTok, { teamDomain: team, aud, nowSec: baseNow, jwksFetcher: mockFetcher }),
    false,
  )

  // 4. Key rotation + anti-DoS refresh cooldown: new kid triggers 1 refresh, subsequent unknown-kid spam within 60s triggers 0 fetches
  activeKeys = [...activeKeys, { kid: 'kid_rotated_02', kty: 'RSA', alg: 'RS256', use: 'sig', n: jwk2.n, e: jwk2.e }]
  const rotatedTok = signJwt({ alg: 'RS256', kid: 'kid_rotated_02' }, validPayload, kp2.privateKey)
  assert.equal(
    await verifyCfAccessJwt(rotatedTok, { teamDomain: team, aud, nowSec: baseNow + 10, jwksFetcher: mockFetcher }),
    true,
  )
  assert.equal(fetchCount, 2)

  for (let i = 0; i < 5; i++) {
    const spamTok = signJwt({ alg: 'RS256', kid: `unknown_kid_${i}` }, validPayload, wrongKp.privateKey)
    assert.equal(
      await verifyCfAccessJwt(spamTok, { teamDomain: team, aud, nowSec: baseNow + 15, jwksFetcher: mockFetcher }),
      false,
    )
  }
  assert.equal(fetchCount, 2, 'Unknown-kid spam within 60s cooldown must not trigger extra JWKS fetches')

  // 4b. Expired-TTL (>1h, `!isFresh`) transient JWKS 502 outage MUST still honor 60s cooldown
  // while immediately serving the bounded 24h stale key without repeated outbound fetches!
  let failingCalls = 0
  const failingFetcher = (async () => {
    failingCalls++
    return new Response('Bad Gateway', { status: 502 })
  }) as typeof fetch
  const postTtlNow = baseNow + 3700 // > 1h JWKS TTL
  const postTtlTok = signJwt(
    { alg: 'RS256', kid: 'kid_primary_01' },
    { ...validPayload, iat: postTtlNow - 10, nbf: postTtlNow - 10, exp: postTtlNow + 3600 },
  )
  assert.equal(
    await verifyCfAccessJwt(postTtlTok, { teamDomain: team, aud, nowSec: postTtlNow, jwksFetcher: failingFetcher }),
    true,
  )
  assert.equal(failingCalls, 1)
  for (let i = 0; i < 5; i++) {
    assert.equal(
      await verifyCfAccessJwt(postTtlTok, { teamDomain: team, aud, nowSec: postTtlNow + 5 + i, jwksFetcher: failingFetcher }),
      true,
    )
    const spamTok = signJwt(
      { alg: 'RS256', kid: `post_ttl_spam_${i}` },
      { ...validPayload, iat: postTtlNow - 10, nbf: postTtlNow - 10, exp: postTtlNow + 3600 },
      wrongKp.privateKey,
    )
    assert.equal(
      await verifyCfAccessJwt(spamTok, { teamDomain: team, aud, nowSec: postTtlNow + 5 + i, jwksFetcher: failingFetcher }),
      false,
    )
  }
  assert.equal(failingCalls, 1, 'Expired-TTL JWKS failure must enforce 60s retry cooldown')

  // 5. Env-level behavior: no-op when both unset, fail-closed on partial config, full two-layer check when configured
  const prevTeam = process.env.CF_ACCESS_TEAM_DOMAIN
  const prevAud = process.env.CF_ACCESS_AUD
  const prevSecret = process.env.ADMIN_SECRET
  try {
    delete process.env.CF_ACCESS_TEAM_DOMAIN
    delete process.env.CF_ACCESS_AUD
    process.env.ADMIN_SECRET = '24-byte-prod-admin-key!!'

    assert.equal(isCfAccessConfigured(), false)
    assert.equal(await verifyCfAccessRequest({ headers: new Headers() }), true)

    // Partial config (only domain set, AUD missing) MUST fail closed!
    process.env.CF_ACCESS_TEAM_DOMAIN = team
    assert.equal(isCfAccessConfigured(), true)
    assert.equal(
      await verifyCfAccessRequest(
        { headers: new Headers({ 'cf-access-jwt-assertion': goodToken }) },
        { nowSec: baseNow, jwksFetcher: mockFetcher },
      ),
      false,
    )

    // Full config requires BOTH valid CF-Access-Jwt-Assertion AND valid admin cookie
    process.env.CF_ACCESS_AUD = aud
    const adminCookie = `${ADMIN_HOST_COOKIE_NAME}=${mintAdminCookieToken()}`

    assert.deepEqual(
      await authorizeAdminRequest(
        { headers: new Headers({ cookie: adminCookie }) },
        { nowSec: baseNow, jwksFetcher: mockFetcher },
      ),
      { cfAccessOk: false, adminOk: false },
    )
    assert.deepEqual(
      await authorizeAdminRequest(
        { headers: new Headers({ 'cf-access-jwt-assertion': goodToken }) },
        { nowSec: baseNow, jwksFetcher: mockFetcher },
      ),
      { cfAccessOk: true, adminOk: false },
    )
    assert.deepEqual(
      await authorizeAdminRequest(
        { headers: new Headers({ 'cf-access-jwt-assertion': goodToken, cookie: adminCookie }) },
        { nowSec: baseNow, jwksFetcher: mockFetcher },
      ),
      { cfAccessOk: true, adminOk: true },
    )
  } finally {
    if (prevTeam === undefined) delete process.env.CF_ACCESS_TEAM_DOMAIN
    else process.env.CF_ACCESS_TEAM_DOMAIN = prevTeam
    if (prevAud === undefined) delete process.env.CF_ACCESS_AUD
    else process.env.CF_ACCESS_AUD = prevAud
    if (prevSecret === undefined) delete process.env.ADMIN_SECRET
    else process.env.ADMIN_SECRET = prevSecret
    resetCfAccessJwksCache()
  }
})

test('RECON-04: /api/file/[id] and /api/photos/[id]/file/[index] return uniform JSON errors and .env.public.example documents CF_ACCESS_*', () => {
  const fileRoute = fs.readFileSync(path.join(WEB_ROOT, 'app/api/file/[id]/route.ts'), 'utf-8')
  const photoFileRoute = fs.readFileSync(path.join(WEB_ROOT, 'app/api/photos/[id]/file/[index]/route.ts'), 'utf-8')

  for (const src of [fileRoute, photoFileRoute]) {
    assert.doesNotMatch(src, /new Response\('Not found'|new Response\('File not found'|new Response\('Origin not allowed'|new Response\('Range not satisfiable'/)
    assert.match(src, /NextResponse\.json\(\{\s*error:\s*'Not found'\s*\},\s*\{\s*status:\s*404/)
  }

  const envExample = fs.readFileSync(path.join(WEB_ROOT, '.env.public.example'), 'utf-8')
  assert.match(envExample, /^CF_ACCESS_TEAM_DOMAIN=$/m)
  assert.match(envExample, /^CF_ACCESS_AUD=$/m)
})
