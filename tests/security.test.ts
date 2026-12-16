import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  corsHeadersFor,
  isAllowedOrigin,
  isBlockedIp,
  isInternalHealthAuthorized,
  sanitizePublicError,
  validateFormatId,
  validateOptionalReferer,
  validatePublicUrl,
} from '../lib/security.ts'

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const PUBLIC_RESOLVER = async () => [{ address: '93.184.216.34' }]

test('SEC-03: isBlockedIp blocks loopback, private, Tailscale, metadata, and IPv4-mapped IPv6', () => {
  const blocked = [
    '0.0.0.0',
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '100.100.100.100',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:100.64.0.1',
    '64:ff9b::10.0.0.1',
    '2002:7f00:0001::1',
    'fc00::1',
    'fd7a:115c:a1e0::1',
    'fe80::1',
    'ff02::1',
    'not-an-ip',
  ]
  for (const ip of blocked) {
    assert.equal(isBlockedIp(ip), true, `Expected ${ip} to be blocked`)
  }

  const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']
  for (const ip of allowed) {
    assert.equal(isBlockedIp(ip), false, `Expected ${ip} to be allowed`)
  }
})

test('SEC-01/02/03: validatePublicUrl rejects flag injection, bad schemes, private IPs, and DNS rebinding', async () => {
  const rejected = [
    '',
    '   ',
    '--exec=touch /tmp/pwned',
    '-f best https://youtube.com/watch?v=123',
    'file:///etc/passwd',
    'ftp://example.com/video.mp4',
    'javascript:alert(1)',
    'https://user:pass@example.com/video.mp4',
    'http://localhost:3000/api/internal/health',
    'http://127.0.0.1:9878/api/state',
    'http://2130706433/', // decimal 127.0.0.1
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1:9879/ping',
    'http://[::1]:3000/',
    'http://[::ffff:127.0.0.1]/',
    'https://desktop-foo.tail1234.ts.net/ping',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://example.com/video\n--exec=id',
  ]

  for (const input of rejected) {
    const res = await validatePublicUrl(input, { resolver: PUBLIC_RESOLVER })
    assert.equal(res.ok, false, `Expected URL to be rejected: ${JSON.stringify(input)}`)
  }

  // DNS rebinding: hostname resolves to a private IP (even alongside a public one)
  const rebindRes = await validatePublicUrl('https://rebind.example.com/v', {
    resolver: async () => [{ address: '93.184.216.34' }, { address: '127.0.0.1' }],
  })
  assert.equal(rebindRes.ok, false)

  // Valid public URL passes
  const good = await validatePublicUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
    resolver: PUBLIC_RESOLVER,
  })
  assert.equal(good.ok, true)
  if (good.ok) {
    assert.equal(good.url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  }
})

test('SEC-03: validateOptionalReferer allows empty and rejects internal URLs', async () => {
  assert.deepEqual(await validateOptionalReferer(undefined, { resolver: PUBLIC_RESOLVER }), {
    ok: true,
    referer: undefined,
  })
  assert.deepEqual(await validateOptionalReferer('', { resolver: PUBLIC_RESOLVER }), {
    ok: true,
    referer: undefined,
  })
  const bad = await validateOptionalReferer('http://127.0.0.1/secret', { resolver: PUBLIC_RESOLVER })
  assert.equal(bad.ok, false)
  const good = await validateOptionalReferer('https://example.com/page', { resolver: PUBLIC_RESOLVER })
  assert.equal(good.ok, true)
})

test('SEC-01: validateFormatId allows standard selectors and blocks CLI flags/metachars', () => {
  const valid = [
    undefined,
    '',
    'b',
    'ba',
    'best',
    'bestaudio',
    'bestvideo*+bestaudio/best',
    'bv*+ba/b',
    'b[height<=720]',
    'bestvideo[height<=1080]+bestaudio/best[height<=1080]',
    '137+bestaudio',
    'hls-1080',
  ]
  for (const fmt of valid) {
    assert.equal(validateFormatId(fmt).ok, true, `Expected formatId to pass: ${String(fmt)}`)
  }

  const invalid = [
    '--exec=id',
    '-f best',
    'b --exec=id',
    'b;rm -rf /',
    '$(whoami)',
    'bestvideo[height<=1080]\n--config-location=/etc/passwd',
    'a'.repeat(100),
  ]
  for (const fmt of invalid) {
    assert.equal(validateFormatId(fmt).ok, false, `Expected formatId to fail: ${fmt}`)
  }
})

test('SEC-01/02: CLI invocations pass -- end-of-options before user URLs', () => {
  const geturlSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/api/geturl/route.ts'), 'utf-8')
  assert.match(geturlSrc, /args\.push\(\s*'--'\s*,\s*checkedUrl\.url\s*\)/)

  const photosSrc = fs.readFileSync(path.join(WEB_ROOT, 'lib/photos.ts'), 'utf-8')
  assert.match(photosSrc, /'--',\s*\r?\n\s*url,/)
})

test('SEC-04/05/06/07/08/09: personal endpoints and cookie/Groq/gallery coupling are removed', () => {
  const mustNotExist = [
    'app/api/desktop',
    'app/api/cookies',
    'app/api/grab',
    'app/api/gallery',
    'app/api/disk',
    'app/api/debug',
    'app/api/transcribe',
    'app/s',
    'lib/gallery.ts',
  ]
  for (const rel of mustNotExist) {
    assert.equal(fs.existsSync(path.join(WEB_ROOT, rel)), false, `Expected ${rel} to be removed`)
  }

  const downloadsSrc = fs.readFileSync(path.join(WEB_ROOT, 'lib/downloads.ts'), 'utf-8')
  assert.doesNotMatch(downloadsSrc, /cookies\.txt|GROQ_API_KEY|registerDownload|Skip Desktop/)

  const photosSrc = fs.readFileSync(path.join(WEB_ROOT, 'lib/photos.ts'), 'utf-8')
  assert.doesNotMatch(photosSrc, /cookies\.txt|--cookies/)

  const workerSrc = fs.readFileSync(path.join(WEB_ROOT, 'workers/ytdlp_worker.py'), 'utf-8')
  assert.doesNotMatch(workerSrc, /cookiefile/)
})

test('SEC-10: CORS never returns wildcard and rejects disallowed origins', () => {
  const prevOrigin = process.env.PUBLIC_ORIGIN
  try {
    process.env.PUBLIC_ORIGIN = 'https://downloadanyvideo.click'
    assert.equal(isAllowedOrigin(null), true)
    assert.equal(isAllowedOrigin('https://downloadanyvideo.click'), true)
    assert.equal(isAllowedOrigin('https://evil.example'), false)

    const allowedHeaders = corsHeadersFor('https://downloadanyvideo.click')
    assert.equal(allowedHeaders['Access-Control-Allow-Origin'], 'https://downloadanyvideo.click')
    assert.equal(allowedHeaders['Vary'], 'Origin')

    const deniedHeaders = corsHeadersFor('https://evil.example')
    assert.equal(deniedHeaders['Access-Control-Allow-Origin'], undefined)
    assert.notEqual(allowedHeaders['Access-Control-Allow-Origin'], '*')
  } finally {
    if (prevOrigin === undefined) delete process.env.PUBLIC_ORIGIN
    else process.env.PUBLIC_ORIGIN = prevOrigin
  }
})

test('SEC-10 & BUG-13: sanitizePublicError strips paths, tracebacks, and personal hints', () => {
  const raw = [
    'Traceback (most recent call last):',
    '  File "/root/grabber-web/workers/ytdlp_worker.py", line 219',
    'ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser',
  ].join('\n')
  const s1 = sanitizePublicError(raw)
  assert.doesNotMatch(s1, /Traceback|\/root\/|--cookies/i)

  const s2 = sanitizePublicError('Stream stalled — datacenter IP likely blocked. Turn off Skip Desktop.')
  assert.doesNotMatch(s2, /Skip Desktop|datacenter IP/i)

  const s3 = sanitizePublicError('ffmpeg failed reading /tmp/grabber-downloads/123_video.mp4')
  assert.doesNotMatch(s3, /\/tmp\/grabber-downloads/)
})

test('SEC-07: internal health guard enforces loopback-only or valid token', () => {
  const prevToken = process.env.INTERNAL_HEALTH_TOKEN
  const makeReq = (headersObj: Record<string, string>) => ({
    headers: new Headers(headersObj),
  })
  try {
    delete process.env.INTERNAL_HEALTH_TOKEN
    assert.equal(isInternalHealthAuthorized(makeReq({ host: 'localhost:3000' })), true)
    assert.equal(isInternalHealthAuthorized(makeReq({ host: '127.0.0.1:3000' })), true)
    assert.equal(isInternalHealthAuthorized(makeReq({ host: '[::1]:3000' })), true)
    assert.equal(
      isInternalHealthAuthorized(makeReq({ host: '127.0.0.1:3000', 'x-forwarded-for': '::ffff:127.0.0.1' })),
      true,
    )
    assert.equal(
      isInternalHealthAuthorized(makeReq({ host: '127.0.0.1:3000', 'x-forwarded-for': '::ffff:172.18.0.1' })),
      true,
    )
    assert.equal(
      isInternalHealthAuthorized(makeReq({ host: 'localhost:3000', 'x-forwarded-for': '203.0.113.5' })),
      false,
    )
    assert.equal(
      isInternalHealthAuthorized(makeReq({ host: '127.0.0.1:3000', 'x-forwarded-for': '127.0.0.1, 203.0.113.5' })),
      false,
    )
    assert.equal(
      isInternalHealthAuthorized(makeReq({ host: 'localhost:3000', 'cf-connecting-ip': '203.0.113.5' })),
      false,
    )
    assert.equal(isInternalHealthAuthorized(makeReq({ host: 'downloadanyvideo.click' })), false)

    process.env.INTERNAL_HEALTH_TOKEN = 'super-secret-health-token'
    assert.equal(
      isInternalHealthAuthorized(
        makeReq({ host: 'downloadanyvideo.click', 'x-internal-token': 'super-secret-health-token' }),
      ),
      true,
    )
    assert.equal(
      isInternalHealthAuthorized(
        makeReq({ host: 'downloadanyvideo.click', 'x-internal-token': 'wrong' }),
      ),
      false,
    )
  } finally {
    if (prevToken === undefined) delete process.env.INTERNAL_HEALTH_TOKEN
    else process.env.INTERNAL_HEALTH_TOKEN = prevToken
  }
})
