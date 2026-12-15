import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('Stage 4A / BUG-13/14/15: GrabberApp has no personal/dead API calls, debug panel, or unsolicited clipboard prompt', () => {
  assert.equal(fs.existsSync(path.join(WEB_ROOT, 'app/components/GallerySheet.tsx')), false)

  const src = fs.readFileSync(path.join(WEB_ROOT, 'app/components/GrabberApp.tsx'), 'utf-8')
  assert.doesNotMatch(src, /\/api\/(desktop|disk|debug|gallery|cookies|grab|transcribe)/)
  assert.doesNotMatch(src, /desktopKey|skipDesktop|Skip Desktop|GallerySheet|dumpServerDebug|showDebug|fallbackModal/)

  // BUG-15: autoDetect must default to false
  assert.match(src, /const defaultSettings = \{\s*autoDetect:\s*false/)

  // Turnstile gate + session check wired
  assert.match(src, /<TurnstileGate\s*\/>/)
  assert.match(src, /ensureTurnstileSession\(\)/)

  // Quiet non-corporate footer hooks present
  assert.match(src, /NEXT_PUBLIC_DESKTOP_URL/)
  assert.match(src, /NEXT_PUBLIC_SUPPORT_URL/)
  assert.match(src, /NEXT_PUBLIC_DMCA_EMAIL/)
})

test('Stage 4B: UploadPanel is 100% local (no /api/transcribe call) and uses BYO .srt', () => {
  const src = fs.readFileSync(path.join(WEB_ROOT, 'app/components/UploadPanel.tsx'), 'utf-8')
  assert.doesNotMatch(src, /\/api\/transcribe|extractAudioTrack/)
  assert.match(src, /Choose \.srt file/)
  assert.match(src, /never uploaded/i)
})
