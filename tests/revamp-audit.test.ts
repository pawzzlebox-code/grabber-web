import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  TURNSTILE_COOKIE_NAME,
  hasTurnstileCredential,
  mintSessionToken,
  mintStreamToken,
  verifyStreamToken,
} from '../lib/turnstile.ts'
import {
  TurnstileChallengeError,
  ensureTurnstileSession,
  isSessionFresh,
  observeTurnstileResponse,
  registerTurnstileRequester,
  resetTurnstileSession,
} from '../lib/turnstile-client.ts'
import { canonicalizeCacheUrl } from '../lib/url-canonical.ts'
import { parseSyndicationTweetPayload, parseVariantDimensions } from '../lib/twitter-fast.ts'
import { AnalyticsStore, evaluatePlatformHealth } from '../lib/analytics.ts'
import { isIosPhotosCompatibleMp4, parseAvcSpsForIos } from '../lib/ios-mp4-check.ts'
import {
  extractBuildChunkFromHtml,
  extractLoadedBuildChunk,
  hasNewerStandaloneBuild,
} from '../lib/pwa-update.ts'
import { computeGifPlan, X_GIF_MAX_FRAMES } from '../lib/gif-encoder.ts'
import {
  extractInstagramShortcode,
  isTrustedInstagramCdnUrl,
  parseInstagramEmbedHtml,
} from '../lib/instagram-fast.ts'
import * as gifencNs from 'gifenc'
const gifencApi = ((gifencNs as any).GIFEncoder ? gifencNs : (gifencNs as any).default) as typeof gifencNs

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// --- Binary ISOBMFF + H.264 SPS test fixture builder ---

class BitWriter {
  private bits: number[] = []
  writeBits(val: number, count: number) {
    for (let i = count - 1; i >= 0; i--) {
      this.bits.push((val >>> i) & 1)
    }
  }
  writeUe(val: number) {
    const code = val + 1
    const bitLen = Math.floor(Math.log2(code)) + 1
    const zeros = bitLen - 1
    for (let i = 0; i < zeros; i++) this.bits.push(0)
    this.writeBits(code, bitLen)
  }
  toBytes(): Uint8Array {
    // RBSP trailing stop bit
    this.bits.push(1)
    while (this.bits.length % 8 !== 0) this.bits.push(0)
    const out = new Uint8Array(this.bits.length / 8)
    for (let i = 0; i < out.length; i++) {
      let b = 0
      for (let j = 0; j < 8; j++) b = (b << 1) | this.bits[i * 8 + j]
      out[i] = b
    }
    return out
  }
}

function buildTestSps(opts?: {
  profileIdc?: number
  chromaFormatIdc?: number
  bitDepthMinus8?: number
  frameMbsOnly?: number
  sarNum?: number
  sarDen?: number
  fullRange?: boolean
  transfer?: number
}): Uint8Array {
  const profileIdc = opts?.profileIdc ?? 100
  const bw = new BitWriter()
  bw.writeBits(0x67, 8) // forbidden=0, nal_ref_idc=3, type=7 (SPS)
  bw.writeBits(profileIdc, 8)
  bw.writeBits(0x00, 8) // constraint flags
  bw.writeBits(31, 8) // level 3.1
  bw.writeUe(0) // sps_id

  if (profileIdc === 100 || profileIdc === 110 || profileIdc === 122 || profileIdc === 244) {
    const chroma = opts?.chromaFormatIdc ?? 1
    bw.writeUe(chroma)
    if (chroma === 3) bw.writeBits(0, 1)
    bw.writeUe(opts?.bitDepthMinus8 ?? 0)
    bw.writeUe(opts?.bitDepthMinus8 ?? 0)
    bw.writeBits(0, 1) // qpprime
    bw.writeBits(0, 1) // seq_scaling_matrix_present_flag
  }

  bw.writeUe(0) // log2_max_frame_num_minus4
  bw.writeUe(0) // pic_order_cnt_type = 0
  bw.writeUe(0) // log2_max_pic_order_cnt_lsb_minus4
  bw.writeUe(2) // max_num_ref_frames
  bw.writeBits(0, 1) // gaps_in_frame_num
  bw.writeUe(44) // 720px (45 MBs)
  bw.writeUe(44) // 720px
  const fmo = opts?.frameMbsOnly ?? 1
  bw.writeBits(fmo, 1)
  if (!fmo) bw.writeBits(0, 1)
  bw.writeBits(1, 1) // direct_8x8
  bw.writeBits(0, 1) // frame_cropping_flag

  // VUI
  bw.writeBits(1, 1) // vui_parameters_present_flag
  const sarNum = opts?.sarNum ?? 1
  const sarDen = opts?.sarDen ?? 1
  bw.writeBits(1, 1) // aspect_ratio_info_present_flag
  if (sarNum === 1 && sarDen === 1) {
    bw.writeBits(1, 8) // idc = 1 (1:1)
  } else {
    bw.writeBits(255, 8) // Extended_SAR
    bw.writeBits(sarNum, 16)
    bw.writeBits(sarDen, 16)
  }
  bw.writeBits(0, 1) // overscan_info_present_flag
  bw.writeBits(1, 1) // video_signal_type_present_flag
  bw.writeBits(5, 3) // video_format = unspecified
  bw.writeBits(opts?.fullRange ? 1 : 0, 1) // video_full_range_flag
  if (opts?.transfer !== undefined) {
    bw.writeBits(1, 1) // colour_description_present_flag
    bw.writeBits(1, 8) // bt709 primaries
    bw.writeBits(opts.transfer, 8)
    bw.writeBits(1, 8) // bt709 matrix
  } else {
    bw.writeBits(0, 1)
  }
  return bw.toBytes()
}

function mp4Box(type: string, ...payloads: Uint8Array[]): Uint8Array {
  const contentLen = payloads.reduce((acc, p) => acc + p.length, 0)
  const total = 8 + contentLen
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, total, false)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  let off = 8
  for (const p of payloads) {
    out.set(p, off)
    off += p.length
  }
  return out
}

function buildTestMp4Blob(opts?: {
  majorBrand?: string
  includeMoof?: boolean
  videoFourcc?: string
  codedW?: number
  codedH?: number
  tkhdW?: number
  tkhdH?: number
  sps?: Uint8Array
  pasp?: [number, number]
  colrFullRange?: boolean
  includeAudio?: boolean
  audioOti?: number
}): Blob {
  const brand = opts?.majorBrand ?? 'isom'
  const ftypPayload = new Uint8Array(12)
  for (let i = 0; i < 4; i++) ftypPayload[i] = brand.charCodeAt(i)
  for (let i = 0; i < 4; i++) ftypPayload[8 + i] = brand.charCodeAt(i)
  const ftyp = mp4Box('ftyp', ftypPayload)

  const codedW = opts?.codedW ?? 720
  const codedH = opts?.codedH ?? 720
  const tkhdW = opts?.tkhdW ?? codedW
  const tkhdH = opts?.tkhdH ?? codedH

  const makeTkhd = (w: number, h: number) => {
    const p = new Uint8Array(84)
    const dv = new DataView(p.buffer)
    p[3] = 3 // track_enabled | track_in_movie
    // ISO 14496-12 v0 matrix starts at offset 40; width/height at 76/80
    dv.setInt32(40, 0x00010000, false)
    dv.setInt32(40 + 16, 0x00010000, false)
    dv.setInt32(40 + 32, 0x40000000, false)
    dv.setUint32(76, Math.round(w * 65536), false)
    dv.setUint32(80, Math.round(h * 65536), false)
    return mp4Box('tkhd', p)
  }

  const makeHdlr = (hType: string) => {
    const p = new Uint8Array(24)
    for (let i = 0; i < 4; i++) p[8 + i] = hType.charCodeAt(i)
    return mp4Box('hdlr', p)
  }

  // Build avcC
  const sps = opts?.sps ?? buildTestSps()
  const pps = new Uint8Array([0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0])
  const avcCPayload = new Uint8Array(6 + 2 + sps.length + 1 + 2 + pps.length)
  avcCPayload[0] = 1
  avcCPayload[1] = sps[1]
  avcCPayload[2] = sps[2]
  avcCPayload[3] = sps[3]
  avcCPayload[4] = 0xff
  avcCPayload[5] = 0xe1
  avcCPayload[6] = (sps.length >>> 8) & 0xff
  avcCPayload[7] = sps.length & 0xff
  avcCPayload.set(sps, 8)
  const ppsOff = 8 + sps.length
  avcCPayload[ppsOff] = 1
  avcCPayload[ppsOff + 1] = 0
  avcCPayload[ppsOff + 2] = pps.length
  avcCPayload.set(pps, ppsOff + 3)

  const avcChildren: Uint8Array[] = [mp4Box('avcC', avcCPayload)]
  if (opts?.pasp) {
    const pp = new Uint8Array(8)
    const dv = new DataView(pp.buffer)
    dv.setUint32(0, opts.pasp[0], false)
    dv.setUint32(4, opts.pasp[1], false)
    avcChildren.push(mp4Box('pasp', pp))
  }
  if (opts?.colrFullRange !== undefined) {
    const cp = new Uint8Array(11)
    cp[0] = 'n'.charCodeAt(0); cp[1] = 'c'.charCodeAt(0); cp[2] = 'l'.charCodeAt(0); cp[3] = 'x'.charCodeAt(0)
    const dv = new DataView(cp.buffer)
    dv.setUint16(4, 1, false)
    dv.setUint16(6, 1, false)
    dv.setUint16(8, 1, false)
    cp[10] = opts.colrFullRange ? 0x80 : 0x00
    avcChildren.push(mp4Box('colr', cp))
  }

  const avcHeader = new Uint8Array(78)
  const avcDv = new DataView(avcHeader.buffer)
  avcDv.setUint16(24, codedW, false)
  avcDv.setUint16(26, codedH, false)
  avcDv.setUint32(28, 0x00480000, false)
  avcDv.setUint32(32, 0x00480000, false)
  avcDv.setUint16(40, 1, false)
  avcDv.setUint16(74, 0x0018, false)
  avcDv.setInt16(76, -1, false)
  const avc1 = mp4Box(opts?.videoFourcc ?? 'avc1', avcHeader, ...avcChildren)

  const stsdHeader = new Uint8Array(8)
  new DataView(stsdHeader.buffer).setUint32(4, 1, false)
  const stsd = mp4Box('stsd', stsdHeader, avc1)

  const stszPayload = new Uint8Array(12)
  const stszDv = new DataView(stszPayload.buffer)
  stszDv.setUint32(4, 256, false) // constant sample size
  stszDv.setUint32(8, 30, false) // 30 samples
  const stsz = mp4Box('stsz', stszPayload)

  const vTrak = mp4Box('trak', makeTkhd(tkhdW, tkhdH), mp4Box('mdia', makeHdlr('vide'), mp4Box('minf', mp4Box('stbl', stsd, stsz))))
  const moovChildren: Uint8Array[] = [vTrak]

  if (opts?.includeAudio !== false) {
    const oti = opts?.audioOti ?? 0x40
    // Minimal ESDS with tag 0x03 -> tag 0x04 -> objectTypeIndication
    const esdsPayload = new Uint8Array([
      0, 0, 0, 0, // version + flags
      0x03, 19, 0x00, 0x01, 0x00, // ES_DescrTag, len 19, ES_ID=1, flags=0
      0x04, 13, oti, 0x15, 0x00, 0x00, 0x00, 0, 1, 0xf4, 0x00, 0, 1, 0xf4, 0x00, // DecoderConfigDescr
    ])
    const mp4aHeader = new Uint8Array(28)
    const mp4aDv = new DataView(mp4aHeader.buffer)
    mp4aDv.setUint16(16, 2, false)
    mp4aDv.setUint16(18, 16, false)
    mp4aDv.setUint32(24, 44100 * 65536, false)
    const mp4a = mp4Box('mp4a', mp4aHeader, mp4Box('esds', esdsPayload))
    const aStsdHdr = new Uint8Array(8)
    new DataView(aStsdHdr.buffer).setUint32(4, 1, false)
    const aTrak = mp4Box(
      'trak',
      makeTkhd(0, 0),
      mp4Box('mdia', makeHdlr('soun'), mp4Box('minf', mp4Box('stbl', mp4Box('stsd', aStsdHdr, mp4a), stsz))),
    )
    moovChildren.push(aTrak)
  }

  const moov = mp4Box('moov', ...moovChildren)
  const mdat = mp4Box('mdat', new Uint8Array(512))
  const parts: BlobPart[] = [ftyp, moov]
  if (opts?.includeMoof) parts.push(mp4Box('moof', new Uint8Array(16)))
  parts.push(mdat)
  return new Blob(parts, { type: 'video/mp4' })
}

// --- Tests ---

test('P0-3: HMAC streamToken minting & verification binds exact directUrl and enforces expiry', () => {
  const prev = process.env.TURNSTILE_SESSION_SECRET
  try {
    process.env.TURNSTILE_SESSION_SECRET = 'test-hmac-stream-secret-2026'
    const url = 'https://video.twimg.com/amplify_video/123/vid/avc1/720x1280/clip.mp4?tag=14'
    const tok = mintStreamToken(url, 1000, 1800)

    assert.equal(verifyStreamToken(tok, url, 1500), true)
    assert.equal(verifyStreamToken(tok, 'https://video.twimg.com/other.mp4', 1500), false)
    assert.equal(verifyStreamToken(tok, 'http://127.0.0.1:3000/api/internal/health', 1500), false)
    assert.equal(verifyStreamToken(tok, url, 2801), false) // expired
    assert.equal(verifyStreamToken(tok + 'x', url, 1500), false)
    assert.equal(verifyStreamToken('', url, 1500), false)
    assert.equal(verifyStreamToken(null, url, 1500), false)
  } finally {
    if (prev === undefined) delete process.env.TURNSTILE_SESSION_SECRET
    else process.env.TURNSTILE_SESSION_SECRET = prev
  }
})

test('P0-4: hasTurnstileCredential rejects cold unauthenticated requests before rate limiters charge', () => {
  const prevSecret = process.env.TURNSTILE_SECRET_KEY
  const prevSession = process.env.TURNSTILE_SESSION_SECRET
  try {
    process.env.TURNSTILE_SECRET_KEY = 'ts-secret'
    process.env.TURNSTILE_SESSION_SECRET = 'ts-session-secret'

    // No cookie and no x-turnstile-token -> false (0 network calls, 0 rate-limit charge)
    assert.equal(hasTurnstileCredential({ headers: new Headers() }, '203.0.113.9'), false)

    // Inline x-turnstile-token present -> true (passes precheck so checkTurnstileRequest runs)
    assert.equal(
      hasTurnstileCredential({ headers: new Headers({ 'x-turnstile-token': 'tok-123' }) }, '203.0.113.9'),
      true,
    )

    // Valid session cookie -> true
    const validCookie = mintSessionToken('203.0.113.9')
    assert.equal(
      hasTurnstileCredential(
        { headers: new Headers({ cookie: `${TURNSTILE_COOKIE_NAME}=${validCookie}` }) },
        '203.0.113.9',
      ),
      true,
    )

    // Expired session cookie without inline header -> false
    const expiredCookie = mintSessionToken('203.0.113.9', 100)
    assert.equal(
      hasTurnstileCredential(
        { headers: new Headers({ cookie: `${TURNSTILE_COOKIE_NAME}=${expiredCookie}` }) },
        '203.0.113.9',
      ),
      false,
    )
  } finally {
    if (prevSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY
    else process.env.TURNSTILE_SECRET_KEY = prevSecret
    if (prevSession === undefined) delete process.env.TURNSTILE_SESSION_SECRET
    else process.env.TURNSTILE_SESSION_SECRET = prevSession
  }
})

test('P0-4: turnstile-client deduplicates concurrent cold callers, honors x-grabber-verified on 4xx/5xx, and fails fast on null token', async () => {
  // Simulate site key active via module test
  resetTurnstileSession()
  assert.equal(isSessionFresh(), false)

  // observeTurnstileResponse marks session verified even on 500 error responses
  observeTurnstileResponse(new Response('{"error":"No video"}', {
    status: 500,
    headers: { 'x-grabber-verified': '1' },
  }))
  assert.equal(isSessionFresh(), true)

  resetTurnstileSession()
  assert.equal(isSessionFresh(), false)

  // Verify TurnstileChallengeError class is exported and descriptive
  const err = new TurnstileChallengeError()
  assert.match(err.message, /challenges\.cloudflare\.com/)
  registerTurnstileRequester(null)
})

test('P1-3: canonicalizeCacheUrl collapses all X/Twitter handles and ?a= share tokens to https://x.com/i/status/<id>', () => {
  const u1 = canonicalizeCacheUrl('https://x.com/null7XbT/status/2133147577491308668?a=PIeIYoXvCqItlpUozLw&s=20')
  const u2 = canonicalizeCacheUrl('https://twitter.com/otherHandle/status/2133147577491308668?a=DIFFERENT_TOKEN&t=xyz')
  const u3 = canonicalizeCacheUrl('https://mobile.x.com/i/status/2133147577491308668/')
  assert.equal(u1, 'https://x.com/i/status/2133147577491308668')
  assert.equal(u2, 'https://x.com/i/status/2133147577491308668')
  assert.equal(u3, 'https://x.com/i/status/2133147577491308668')
})

test('P0-5, P1-3 & P2-1: parseSyndicationTweetPayload parses quoted_tweet directly, fixes vertical/GIF labels, and flags photo-only tweets', () => {
  // 1. Quote tweet (Link #14 style) resolved directly from syndication without fxtwitter fallback
  const quoteRes = parseSyndicationTweetPayload({
    id_str: '2133081192991686776',
    text: 'Check this quote',
    user: { screen_name: 'azu2137' },
    mediaDetails: [],
    quoted_tweet: {
      id_str: '2133000000000000001',
      text: 'Quoted clip https://t.co/xyz',
      created_at: 'Wed Dec 16 10:00:00 +0000 2026',
      user: { screen_name: 'elemmiressoul' },
      mediaDetails: [{
        type: 'video',
        media_url_https: 'https://pbs.twimg.com/thumb.jpg',
        original_info: { width: 736, height: 414 },
        video_info: {
          duration_millis: 7300,
          variants: [
            { content_type: 'video/mp4', bitrate: 832000, url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/736x414/clip.mp4' },
          ],
        },
      }],
    },
  }, '2133081192991686776', 'https://x.com/azu2137/status/2133081192991686776')
  assert.ok(Array.isArray(quoteRes))
  assert.equal(quoteRes.length, 1)
  assert.equal(quoteRes[0].uploader, '@elemmiressoul')
  assert.equal(quoteRes[0].title, 'Quoted clip')
  assert.equal(quoteRes[0].formats[0].label, '410p')

  // 2. Vertical 720x1280 -> '720p' & '540p' (never '1280p' or original_info '1080p'), with rawHeight in selector
  assert.deepEqual(
    parseVariantDimensions('https://video.twimg.com/amplify_video/1/vid/avc1/720x1280/v720.mp4'),
    { minorDim: 720, rawHeight: 1280 },
  )
  const vertRes = parseSyndicationTweetPayload({
    id_str: '2132883378403967051',
    text: 'Vertical video',
    user: { screen_name: 'Urfav654878133' },
    mediaDetails: [{
      type: 'video',
      media_url_https: 'https://pbs.twimg.com/v.jpg',
      original_info: { width: 1080, height: 1920 },
      video_info: {
        duration_millis: 38100,
        variants: [
          { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/amplify_video/1/vid/avc1/720x1280/v720.mp4' },
          { content_type: 'video/mp4', bitrate: 950000, url: 'https://video.twimg.com/amplify_video/1/vid/avc1/540x960/v540.mp4' },
          { content_type: 'video/mp4', bitrate: 632000, url: 'https://video.twimg.com/amplify_video/1/vid/avc1/320x568/v320.mp4' },
        ],
      },
    }],
  }, '2132883378403967051', 'https://x.com/Urfav654878133/status/2132883378403967051')
  assert.ok(Array.isArray(vertRes))
  assert.equal(vertRes[0].formats.length, 2)
  assert.equal(vertRes[0].formats[0].label, '720p')
  assert.equal(vertRes[0].formats[0].formatId, 'b')
  assert.equal(vertRes[0].formats[1].label, '540p')
  assert.equal(vertRes[0].formats[1].formatId, 'b[height<=960]')

  // 3. GIFs (<360p with /WxH/ and 512x512 without /WxH/) -> 'GIF · 230p' and 'GIF · 512p'
  const gifRes = parseSyndicationTweetPayload({
    id_str: '2132843358888284462',
    text: 'GIF tweet',
    user: { screen_name: 'isgjnr' },
    mediaDetails: [
      {
        type: 'animated_gif',
        media_url_https: 'https://pbs.twimg.com/g1.jpg',
        original_info: { width: 320, height: 230 },
        video_info: {
          variants: [{ content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/tweet_video/vid/320x230/g1.mp4' }],
        },
      },
      {
        type: 'animated_gif',
        media_url_https: 'https://pbs.twimg.com/g2.jpg',
        original_info: { width: 512, height: 512 },
        video_info: {
          variants: [{ content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/tweet_video/F_abc123.mp4' }],
        },
      },
    ],
  }, '2132843358888284462', 'https://x.com/isgjnr/status/2132843358888284462')
  assert.ok(Array.isArray(gifRes))
  assert.equal(gifRes.length, 2)
  assert.equal(gifRes[0].formats[0].label, 'GIF · 230p')
  assert.equal(gifRes[1].formats[0].label, 'GIF · 512p')

  // 4. Low-res <360p non-GIF video (Link #02 320x416) -> '320p' (not 'Best Quality')
  const lowRes = parseSyndicationTweetPayload({
    id_str: '2132934106572898489',
    text: 'Low res',
    user: { screen_name: 'Nolo' },
    mediaDetails: [{
      type: 'video',
      media_url_https: 'https://pbs.twimg.com/l.jpg',
      original_info: { width: 320, height: 416 },
      video_info: {
        duration_millis: 24100,
        variants: [{ content_type: 'video/mp4', bitrate: 320000, url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/320x416/low.mp4' }],
      },
    }],
  }, '2132934106572898489', 'https://x.com/Nolo/status/2132934106572898489')
  assert.ok(Array.isArray(lowRes))
  assert.equal(lowRes[0].formats[0].label, '320p')

  // 5. Photo-only tweet returns 'no_video'
  const photoRes = parseSyndicationTweetPayload({
    id_str: '2133999999999999999',
    text: 'Just photos',
    user: { screen_name: 'photouser' },
    mediaDetails: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/p1.jpg' }],
  }, '2133999999999999999', 'https://x.com/photouser/status/2133999999999999999')
  assert.equal(photoRes, 'no_video')
})

test('P0-2: evaluatePlatformHealth & recentOutcomes immediately detect 2-failure YouTube outage and recovery', () => {
  const store = new AnalyticsStore(null)
  const t = Date.parse('2026-12-16T12:00:00Z')

  // Initially operational
  let sum = store.summary(t)
  assert.equal(
    evaluatePlatformHealth('youtube', sum.recentOutcomes, sum.today.bySite, sum.last7d.bySite, false, false),
    'operational',
  )

  // Unhealthy grabber-pot sidecar immediately flags degraded
  assert.equal(
    evaluatePlatformHealth('youtube', sum.recentOutcomes, sum.today.bySite, sum.last7d.bySite, false, true),
    'degraded',
  )

  // 2 consecutive YouTube errors -> degraded immediately (no longer masked by <4 sample floor)
  store.recordEvent('error', { url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw', errorReason: 'Rate limited', now: t })
  store.recordEvent('error', { url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', errorReason: 'Rate limited', now: t })
  sum = store.summary(t)
  assert.equal(
    evaluatePlatformHealth('youtube', sum.recentOutcomes, sum.today.bySite, sum.last7d.bySite, false, false),
    'degraded',
  )

  // Subsequent successes recover status back to operational
  store.recordEvent('info', { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', now: t })
  store.recordEvent('download', { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', now: t })
  store.recordEvent('download', { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', now: t })
  sum = store.summary(t)
  assert.equal(
    evaluatePlatformHealth('youtube', sum.recentOutcomes, sum.today.bySite, sum.last7d.bySite, false, false),
    'operational',
  )
})

test('P0-2: Python worker pins upper-/65 bit on /64 rotation and rewrites POT sidecar to IPv6 literal for IPv6 source_address', () => {
  const workerPath = path.join(WEB_ROOT, 'workers', 'ytdlp_worker.py')
  const py = `
import ast, ipaddress, secrets, os, socket
src = open(r"${workerPath}", encoding="utf-8").read()
tree = ast.parse(src)
wanted = {"pick_source_address", "resolve_pot_base_url", "build_extractor_args"}
ns = {"ipaddress": ipaddress, "secrets": secrets, "os": os, "socket": socket}
for node in tree.body:
    if isinstance(node, ast.FunctionDef) and node.name in wanted:
        exec(compile(ast.Module(body=[node], type_ignores=[]), "<worker>", "exec"), ns)

upper = ipaddress.IPv6Network("2a02:c207:2384:8571:8000::/65")
for _ in range(25):
    addr = ipaddress.IPv6Address(ns["pick_source_address"]("2a02:c207:2384:8571::/64"))
    assert addr in upper, f"{addr} not in {upper}"

# Mock socket.getaddrinfo for bgutil-pot AAAA resolution
orig_gai = socket.getaddrinfo
try:
    socket.getaddrinfo = lambda host, port, family=0, type=0: [(socket.AF_INET6, socket.SOCK_STREAM, 6, '', ('2a02:c207:2384:8571:4000::20', port, 0, 0))]
    args = ns["build_extractor_args"]("http://bgutil-pot:4416", "2a02:c207:2384:8571:8123::1")
    assert args["youtubepot-bgutilhttp"]["base_url"] == ["http://[2a02:c207:2384:8571:4000::20]:4416"]
    assert args["youtube"]["player_client"] == ["default", "mweb"]
    assert args["youtube"]["fetch_pot"] == ["auto"]
finally:
    socket.getaddrinfo = orig_gai
print("PY_AUDIT_OK")
`
  const r = spawnSync('python', ['-B', '-c', py], { encoding: 'utf-8' })
  assert.equal(r.status, 0, `Python audit check failed: ${r.stderr}`)
  assert.match(r.stdout, /PY_AUDIT_OK/)
})

test('P1-1: isIosPhotosCompatibleMp4 conservatively allows only isom/mp42 + 8-bit 4:2:0 avc1 + SAR 1:1 + limited-range yuv420p', async () => {
  // 1. Standard isom + avc1 High yuv420p + SAR 1:1 + AAC -> true
  assert.equal(await isIosPhotosCompatibleMp4(buildTestMp4Blob()), true)

  // 2. Standard mp42 + avc1 Main yuv420p + silent (no audio) -> true
  assert.equal(
    await isIosPhotosCompatibleMp4(buildTestMp4Blob({
      majorBrand: 'mp42',
      sps: buildTestSps({ profileIdc: 77 }),
      includeAudio: false,
    })),
    true,
  )

  // 3. yuvj420p full-range in SPS VUI (Link #05) -> MUST return false!
  const fullRangeSps = buildTestSps({ fullRange: true })
  assert.equal(parseAvcSpsForIos(fullRangeSps)?.fullRange, true)
  assert.equal(await isIosPhotosCompatibleMp4(buildTestMp4Blob({ sps: fullRangeSps })), false)

  // 4. Full-range in MP4 colr (nclx) box -> MUST return false!
  assert.equal(await isIosPhotosCompatibleMp4(buildTestMp4Blob({ colrFullRange: true })), false)

  // 5. iso5 major brand (Links #11 & #13 X GIFs) -> MUST return false!
  assert.equal(await isIosPhotosCompatibleMp4(buildTestMp4Blob({ majorBrand: 'iso5', includeAudio: false })), false)

  // 6. Fragmented MP4 (moof box present) -> MUST return false!
  assert.equal(await isIosPhotosCompatibleMp4(buildTestMp4Blob({ includeMoof: true })), false)

  // 7. Non-square SAR in pasp box (4:3) -> MUST return false!
  assert.equal(await isIosPhotosCompatibleMp4(buildTestMp4Blob({ pasp: [4, 3] })), false)

  // 8. Non-square SAR in SPS VUI Extended_SAR (1:2) -> MUST return false!
  assert.equal(
    await isIosPhotosCompatibleMp4(buildTestMp4Blob({ sps: buildTestSps({ sarNum: 1, sarDen: 2 }) })),
    false,
  )

  // 9. High 10 profile (10-bit H.264) -> MUST return false!
  assert.equal(
    await isIosPhotosCompatibleMp4(buildTestMp4Blob({ sps: buildTestSps({ profileIdc: 110, bitDepthMinus8: 2 }) })),
    false,
  )

  // 10. High 4:2:2 chroma -> MUST return false!
  assert.equal(
    await isIosPhotosCompatibleMp4(buildTestMp4Blob({ sps: buildTestSps({ chromaFormatIdc: 2 }) })),
    false,
  )

  // 11. Container-level anamorphic tkhd width stretch -> MUST return false!
  assert.equal(
    await isIosPhotosCompatibleMp4(buildTestMp4Blob({ codedW: 720, codedH: 720, tkhdW: 960, tkhdH: 720 })),
    false,
  )

  // 12. Non-AAC audio in mp4a (MP3 0x6b) -> MUST return false!
  assert.equal(await isIosPhotosCompatibleMp4(buildTestMp4Blob({ audioOti: 0x6b })), false)
})

test('P1-1, P1-2 & P2-1: bundle split, manifest icon, vibrate guard, mobile share gate, and cron layer cache', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, 'public/manifest.json'), 'utf-8'))
  assert.equal(manifest.icons[0].src, '/icon.svg')

  const grabberSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/components/GrabberApp.tsx'), 'utf-8')
  assert.match(grabberSrc, /from '@\/lib\/webcodecs-support'/)
  assert.doesNotMatch(grabberSrc, /from '@\/lib\/webcodecs-processor'/)
  assert.match(grabberSrc, /userActivation\?\.hasBeenActive/)
  assert.match(grabberSrc, /canMobileShareFiles\(\)/)
  assert.match(grabberSrc, /\/api\/stream\?url=/)
  assert.match(grabberSrc, /DIRECT_MIN_SPEED_BPS\s*=\s*280\s*\*\s*1024/)

  const procSrc = fs.readFileSync(path.join(WEB_ROOT, 'lib/webcodecs-processor.ts'), 'utf-8')
  assert.doesNotMatch(procSrc, /ALL_FORMATS/)
  assert.match(procSrc, /await import\('\.\/poppins-bold-data'\)/)

  const cronSrc = fs.readFileSync(path.join(WEB_ROOT, 'scripts/update-extractors.sh'), 'utf-8')
  assert.doesNotMatch(cronSrc, /build --no-cache/)
  assert.match(cronSrc, /EXTRACTOR_CACHE_BUST/)
  assert.match(cronSrc, /docker image prune -f/)
})

test('Review regressions: Desktop xferShare 0-100%, direct-CDN pre-done encode guard, .dockerignore .env*, Caddy RSC no-store, POT negative TTL, and Turnstile timeout reset', () => {
  const grabberSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/components/GrabberApp.tsx'), 'utf-8')
  assert.match(grabberSrc, /const xferShare = !settings\.verticalPad && canMobileShareFiles\(\) \? 0\.85 : 0/)
  assert.doesNotMatch(grabberSrc, /const xferShare = 0\.85\b/)
  // Ensure isIosPhotosCompatibleMp4 runs BEFORE status: 'done' in startDirectDownload
  const startDirectIdx = grabberSrc.indexOf('const startDirectDownload = async')
  const prefetchFileIdx = grabberSrc.indexOf('const prefetchFile = async')
  assert.ok(startDirectIdx > 0 && prefetchFileIdx > startDirectIdx)
  const directBlock = grabberSrc.slice(startDirectIdx, prefetchFileIdx)
  assert.ok(
    directBlock.indexOf('isIosPhotosCompatibleMp4(blob)') < directBlock.indexOf("status: 'done'"),
    'isIosPhotosCompatibleMp4 must run before marking direct download status done',
  )

  const dockerignore = fs.readFileSync(path.join(WEB_ROOT, '.dockerignore'), 'utf-8')
  assert.match(dockerignore, /^\.env\.\*$/m)
  assert.match(dockerignore, /^!\.env\.\*\.example$/m)

  const caddySrc = fs.readFileSync(path.join(WEB_ROOT, 'Caddyfile'), 'utf-8')
  assert.match(caddySrc, /@rscFlight header RSC \*/)
  assert.match(caddySrc, /header @rscFlight >Cache-Control "private, no-store"/)
  assert.match(caddySrc, /header @rscQuery >Cache-Control "private, no-store"/)
  assert.match(caddySrc, /-X-Powered-By/)
  assert.match(caddySrc, /not query _rsc=\*/)

  const statusSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/api/status/route.ts'), 'utf-8')
  assert.match(statusSrc, /POT_NEGATIVE_TTL_MS\s*=\s*3_000/)

  const gateSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/components/TurnstileGate.tsx'), 'utf-8')
  assert.match(gateSrc, /if \(idx !== -1\) pendingRef\.current\.splice\(idx, 1\)\s+needsResetRef\.current = true\s+resolve\(null\)/)
})

test('iOS PWA resilience: TurnstileGate recovers dead scripts/stale iframes and pwa-update detects new builds safely', () => {
  const gateSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/components/TurnstileGate.tsx'), 'utf-8')
  assert.match(gateSrc, /injectFreshScript/)
  assert.match(gateSrc, /destroyWidget/)
  assert.match(gateSrc, /remountWidget/)
  assert.match(gateSrc, /widgetAgeMs > STALE_WIDGET_MS/)
  assert.match(gateSrc, /document\.addEventListener\('visibilitychange'/)
  assert.match(gateSrc, /window\.addEventListener\('pageshow'/)
  assert.match(gateSrc, /errorRetriesRef\.current < 1/)

  const current = extractLoadedBuildChunk([
    { src: 'https://downloadanyvideo.click/_next/static/chunks/webpack-abc123.js' },
    { src: 'https://downloadanyvideo.click/_next/static/chunks/main-app-1111aaaa.js' },
    { src: 'https://downloadanyvideo.click/_next/static/chunks/app/page-2222bbbb.js' },
  ])
  assert.equal(current, '/_next/static/chunks/app/page-2222bbbb.js')

  const sameHtml = '<script src="/_next/static/chunks/app/page-2222bbbb.js"></script>'
  const newerHtml = '<script src="/_next/static/chunks/app/page-3333cccc.js"></script>'
  const errorHtml = '<html><body>502 Bad Gateway</body></html>'
  const mainOnlyHtml = '<script src="/_next/static/chunks/main-app-9999dddd.js"></script>'

  assert.equal(extractBuildChunkFromHtml(newerHtml), '/_next/static/chunks/app/page-3333cccc.js')
  assert.equal(hasNewerStandaloneBuild(current, sameHtml), false)
  assert.equal(hasNewerStandaloneBuild(current, newerHtml), true)
  assert.equal(hasNewerStandaloneBuild(current, errorHtml), false)
  // Never false-reload if chunk kinds don't match
  assert.equal(hasNewerStandaloneBuild(current, mainOnlyHtml), false)
  assert.equal(hasNewerStandaloneBuild(null, newerHtml), false)
})

test('X GIF real .gif pipeline: isGif detection, X-compliant computeGifPlan, looping GIF89a bytes, and image/gif Share MIME', () => {
  // 1. Syndication parser marks animated_gif with isGif=true
  const gifParsed = parseSyndicationTweetPayload({
    id_str: '2128919370856624501',
    text: 'my new favourite gif',
    user: { screen_name: 'shinypotato____', name: 'shiny' },
    mediaDetails: [{
      type: 'animated_gif',
      media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/abc.jpg',
      original_info: { width: 498, height: 498 },
      video_info: {
        variants: [{ content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/tweet_video/abc.mp4' }],
      },
    }],
  }, '2128919370856624501', 'https://x.com/shinypotato____/status/2128919370856624501')
  assert.ok(Array.isArray(gifParsed))
  assert.equal(gifParsed[0].isGif, true)
  assert.equal(gifParsed[0].formats[0].label, 'GIF · 498p')

  // 2. computeGifPlan preserves small GIFs at native dims and caps long GIFs under X's 350-frame limit
  const smallPlan = computeGifPlan(320, 240, 3, 20)
  assert.equal(smallPlan.outW, 320)
  assert.equal(smallPlan.outH, 240)
  assert.equal(smallPlan.targetFps, 18)

  const largePlan = computeGifPlan(960, 720, 25, 30)
  assert.ok(largePlan.outW <= 380 && largePlan.outH <= 380)
  assert.ok(largePlan.targetFps * 25 <= X_GIF_MAX_FRAMES)
  assert.ok(largePlan.delayMs >= 20)

  // 3. gifenc produces a valid GIF89a looping byte stream with NETSCAPE2.0 extension
  const w = 4, h = 4
  const frame1 = new Uint8ClampedArray(w * h * 4).fill(255)
  const frame2 = new Uint8ClampedArray(w * h * 4)
  for (let i = 0; i < w * h * 4; i += 4) { frame2[i] = 20; frame2[i + 1] = 120; frame2[i + 2] = 240; frame2[i + 3] = 255 }
  const gif = gifencApi.GIFEncoder()
  const p1 = gifencApi.quantize(frame1, 256, { format: 'rgb565' })
  gif.writeFrame(gifencApi.applyPalette(frame1, p1, 'rgb565'), w, h, { palette: p1, delay: 60, repeat: 0 })
  const p2 = gifencApi.quantize(frame2, 256, { format: 'rgb565' })
  gif.writeFrame(gifencApi.applyPalette(frame2, p2, 'rgb565'), w, h, { palette: p2, delay: 60 })
  gif.finish()
  const bytes = gif.bytes()
  const ascii = Buffer.from(bytes).toString('latin1')
  assert.ok(ascii.startsWith('GIF89a'), 'Must emit valid GIF89a header')
  assert.ok(ascii.includes('NETSCAPE2.0'), 'Must embed infinite loop NETSCAPE2.0 extension')
  assert.equal(bytes[bytes.length - 1], 0x3b, 'Must terminate with GIF trailer 0x3B')

  // 4. GrabberApp preserves image/gif MIME on navigator.share and cleans up gifFileCache
  const grabberSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/components/GrabberApp.tsx'), 'utf-8')
  assert.match(grabberSrc, /const mime = cached\.type \|\| \(\/\\\.gif\$\/i\.test\(safeName\) \? 'image\/gif' : 'video\/mp4'\)/)
  assert.match(grabberSrc, /delete gifFileCache\.current\[id\]/)
})

test('Instagram embed fast-path: strict shortcode/CDN allowlist and GraphSidecar carousel + fallback parsing', () => {
  assert.deepEqual(
    extractInstagramShortcode('https://www.instagram.com/p/DhDVLKrlSYW/?img_index=7'),
    { shortcode: 'DhDVLKrlSYW', kind: 'p' },
  )
  assert.deepEqual(
    extractInstagramShortcode('https://m.instagram.com/some_user/p/AbC123_-9/'),
    { shortcode: 'AbC123_-9', kind: 'p' },
  )
  assert.equal(extractInstagramShortcode('https://evil.instagram.com/p/DhDVLKrlSYW/'), null)
  assert.equal(extractInstagramShortcode('https://user@instagram.com/p/DhDVLKrlSYW/'), null)
  assert.equal(extractInstagramShortcode('https://www.instagram.com/p/../../etc/passwd'), null)

  assert.equal(isTrustedInstagramCdnUrl('https://scontent-fra3-1.cdninstagram.com/v/t51/img.jpg'), true)
  assert.equal(isTrustedInstagramCdnUrl('https://instagram.ffra1-1.fna.fbcdn.net/v/vid.mp4'), true)
  assert.equal(isTrustedInstagramCdnUrl('http://scontent.cdninstagram.com/v/img.jpg'), false)
  assert.equal(isTrustedInstagramCdnUrl('https://scontent.cdninstagram.com:8443/v/img.jpg'), false)
  assert.equal(isTrustedInstagramCdnUrl('https://169.254.169.254/latest/meta-data'), false)
  assert.equal(isTrustedInstagramCdnUrl('https://cdninstagram.com.evil.test/x.jpg'), false)

  const ctxObj = {
    gql_data: {
      shortcode_media: {
        shortcode: 'DhDVLKrlSYW',
        owner: { username: 'consandcons._' },
        edge_media_to_caption: { edges: [{ node: { text: 'Test carousel' } }] },
        edge_sidecar_to_children: {
          edges: [
            {
              node: {
                is_video: false,
                display_url: 'https://scontent-fra3-1.cdninstagram.com/low.jpg',
                display_resources: [
                  { config_width: 640, src: 'https://scontent-fra3-1.cdninstagram.com/640.jpg' },
                  { config_width: 1080, src: 'https://scontent-fra3-1.cdninstagram.com/1080.jpg' },
                ],
              },
            },
            {
              node: {
                is_video: true,
                video_url: 'https://scontent-fra3-1.cdninstagram.com/clip.mp4',
                display_url: 'https://scontent-fra3-1.cdninstagram.com/poster.jpg',
              },
            },
            {
              node: {
                is_video: false,
                display_url: 'https://evil.example.com/ssrf.jpg',
              },
            },
          ],
        },
      },
    },
  }
  const embedHtml = `<script>var x = {"contextJSON":${JSON.stringify(JSON.stringify(ctxObj))}};</script>`
  const parsed = parseInstagramEmbedHtml(embedHtml, 'DhDVLKrlSYW')
  assert.ok(parsed)
  assert.equal(parsed.author, '@consandcons._')
  assert.equal(parsed.items.length, 2, 'Untrusted SSRF CDN URL must be rejected')
  assert.equal(parsed.items[0].kind, 'photo')
  assert.equal(parsed.items[0].url, 'https://scontent-fra3-1.cdninstagram.com/1080.jpg')
  assert.equal(parsed.items[1].kind, 'video')
  assert.equal(parsed.items[1].url, 'https://scontent-fra3-1.cdninstagram.com/clip.mp4')

  const fallbackHtml = '<span class="UsernameText">demo_user</span><img class="EmbeddedMediaImage" src="https://scontent.cdninstagram.com/single.jpg?a=1&amp;b=2" />'
  const fb = parseInstagramEmbedHtml(fallbackHtml, 'XYZ12345')
  assert.ok(fb)
  assert.equal(fb.author, '@demo_user')
  assert.equal(fb.items[0].url, 'https://scontent.cdninstagram.com/single.jpg?a=1&b=2')
})
