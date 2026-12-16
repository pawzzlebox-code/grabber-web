import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AnalyticsStore, classifyPlatform } from '../lib/analytics.ts'
import { checkFeedbackRespectful } from '../lib/moderation.ts'
import {
  ADMIN_COOKIE_NAME,
  isAdminConfigured,
  isAdminRequest,
  mintAdminCookieToken,
  verifyAdminCookieToken,
  verifyAdminPassword,
} from '../lib/admin-auth.ts'

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('Analytics: classifyPlatform groups major hosts cleanly', () => {
  assert.equal(classifyPlatform('https://youtu.be/abc'), 'youtube')
  assert.equal(classifyPlatform('https://www.youtube.com/watch?v=abc'), 'youtube')
  assert.equal(classifyPlatform('https://x.com/user/status/1'), 'x')
  assert.equal(classifyPlatform('https://twitter.com/user/status/1'), 'x')
  assert.equal(classifyPlatform('https://www.instagram.com/reel/xyz'), 'instagram')
  assert.equal(classifyPlatform('https://www.tiktok.com/@u/video/1'), 'tiktok')
  assert.equal(classifyPlatform('https://vimeo.com/12345'), 'other')
})

test('AnalyticsStore: records per-platform stats, errors, maintenance, and bug reports', () => {
  const store = new AnalyticsStore(null) // in-memory for unit test
  const t = Date.parse('2026-12-15T12:00:00Z')

  store.recordEvent('info', { url: 'https://x.com/a/status/1', now: t })
  store.recordEvent('download', { url: 'https://x.com/a/status/1', now: t })
  store.recordEvent('photo', { url: 'https://instagram.com/p/abc', now: t })
  store.recordEvent('error', { url: 'https://youtube.com/watch?v=1', errorReason: 'HTTP 429 Too Many Requests', now: t })

  const sum = store.summary(t)
  assert.equal(sum.today.info, 1)
  assert.equal(sum.today.download, 1)
  assert.equal(sum.today.photo, 1)
  assert.equal(sum.today.error, 1)
  assert.equal(sum.today.bySite.x.ok, 1)
  assert.equal(sum.today.bySite.instagram.ok, 1)
  assert.equal(sum.today.bySite.youtube.err, 1)
  assert.equal(sum.topErrors[0].reason, 'Rate limited / 429')

  // Maintenance toggle
  assert.equal(store.getMaintenance().enabled, false)
  store.setMaintenance({ enabled: true, message: 'Upgrading yt-dlp' })
  assert.deepEqual(store.getMaintenance(), { enabled: true, message: 'Upgrading yt-dlp' })

  // Bug reports: create, resolve, delete
  const r = store.addBugReport({
    note: 'Stuck on Safari',
    url: 'https://x.com/a/status/1',
    errorText: 'Load failed',
    platform: 'iOS Safari',
    webCodecs: true,
  })
  assert.equal(store.listBugReports().length, 1)
  assert.equal(store.summary(t).openReports, 1)
  assert.equal(store.setBugReportStatus(r.id, 'resolved'), true)
  assert.equal(store.summary(t).openReports, 0)
  assert.equal(store.deleteBugReport(r.id), true)
  assert.equal(store.listBugReports().length, 0)
})

test('Admin Auth: disabled when unset, timing-safe secret check, HMAC cookie verification', () => {
  const prev = process.env.ADMIN_SECRET
  try {
    delete process.env.ADMIN_SECRET
    assert.equal(isAdminConfigured(), false)
    assert.equal(verifyAdminPassword('anything123'), false)

    process.env.ADMIN_SECRET = 'short'
    assert.equal(isAdminConfigured(), false)

    process.env.ADMIN_SECRET = 'super-strong-admin-key-2026'
    assert.equal(isAdminConfigured(), true)
    assert.equal(verifyAdminPassword('wrong-password-1234567890'), false)
    assert.equal(verifyAdminPassword('super-strong-admin-key-2026'), true)

    const token = mintAdminCookieToken(1000)
    assert.equal(verifyAdminCookieToken(token, 1100), true)
    assert.equal(verifyAdminCookieToken(token, 999_999), false)
    assert.equal(verifyAdminCookieToken(token + 'x', 1100), false)

    assert.equal(
      isAdminRequest({ headers: new Headers({ cookie: `${ADMIN_COOKIE_NAME}=${token}` }) }),
      false, // expired relative to real Date.now()
    )
    const liveToken = mintAdminCookieToken()
    assert.equal(
      isAdminRequest({ headers: new Headers({ cookie: `${ADMIN_COOKIE_NAME}=${liveToken}` }) }),
      true,
    )
  } finally {
    if (prev === undefined) delete process.env.ADMIN_SECRET
    else process.env.ADMIN_SECRET = prev
  }
})

test('UX & Growth: GrabberApp supports ?url= auto-fetch, live status check, iOS Home Screen tip, and feedback modal', () => {
  const appSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/components/GrabberApp.tsx'), 'utf-8')
  assert.match(appSrc, /params\.get\('url'\)/)
  assert.match(appSrc, /Add to Home Screen/)
  assert.match(appSrc, /BugReportModal/)
  assert.match(appSrc, /Ideas &amp; Bugs/)
  assert.match(appSrc, /\/api\/status/)
  assert.doesNotMatch(appSrc, /No ads/i)

  const adminPageSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/admin/page.tsx'), 'utf-8')
  assert.match(adminPageSrc, /index:\s*false/)

  // Feedback modal must not autoFocus on mobile (avoids unwanted keyboard popup)
  const modalSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/components/BugReportModal.tsx'), 'utf-8')
  assert.doesNotMatch(modalSrc, /\bautoFocus\b/)
})

test('Activity Log: AnalyticsStore records recent lookups, downloads, and silent client errors', () => {
  const store = new AnalyticsStore(null)
  store.recordEvent('info', { url: 'https://x.com/i/status/1', stage: 'info', detail: 'MISS · 1080p', ms: 240 })
  store.recordActivity({
    kind: 'error',
    stage: 'webcodecs',
    ok: false,
    url: 'https://x.com/i/status/1',
    detail: 'WebCodecs encode failed',
    ms: 1200,
    device: 'iOS Safari',
  })

  const log = store.listActivity()
  assert.equal(log.length, 2)
  assert.equal(log[0].stage, 'webcodecs')
  assert.equal(log[0].ok, false)
  assert.equal(log[0].device, 'iOS Safari')
  assert.equal(log[1].stage, 'info')
  assert.equal(log[1].ms, 240)

  store.clearActivity()
  assert.equal(store.listActivity().length, 0)
})

test('Moderation: checkFeedbackRespectful blocks profanity, obfuscation, hostility, and allows normal bug/feature notes', () => {
  const allowed = [
    'Video stuck at 50% on iPhone Safari when downloading an Instagram reel',
    'Would love a shortcut to convert to MP3 or support Threads links!',
    'Audio is missing on 1080p YouTube video https://youtube.com/watch?v=abc123',
    'Can you add a class or pass-through option for 4K HDR videos?',
    '',
  ]
  for (const msg of allowed) {
    assert.equal(checkFeedbackRespectful(msg).ok, true, `Expected benign text to pass: ${msg}`)
  }

  const blocked = [
    'This site is fucking broken',
    'f*ck you dev',
    'f u c k this app',
    'you are an idiot and loser',
    'your app is pure trash and garbage',
    'k y s',
    'THIS WHOLE APP IS COMPLETELY USELESS AND NEVER WORKS AT ALL!!!',
  ]
  for (const msg of blocked) {
    assert.equal(checkFeedbackRespectful(msg).ok, false, `Expected abusive text to be blocked: ${msg}`)
  }
})
