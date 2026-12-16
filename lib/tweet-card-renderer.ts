// Pixel-accurate X (Twitter) iOS dark-mode 9:16 (1080x1920) Tweet Card compositor
// for in-browser WebCodecs video encoding.
//
// Calibrated directly against real X iOS dark-mode screenshots normalized to
// 1080px width: 24px outer margin, 126px avatar, 174px content column, 46px
// header/body typography, X-blue (#1d9bf0) hashtags & mentions, 36px quoted
// tweet padding, Grok "Translated from <Language>" line, and official 52px-box
// (43px visual glyph) 6-icon X engagement bar with 39px counts.

import type { TweetCardMeta, TweetVerifiedType } from './twitter-fast'

export interface TweetCardRenderOptions {
  meta: TweetCardMeta
  showStats: boolean
  /** Render X's Grok English translation when the tweet is non-English (default true). */
  translate?: boolean
}

export interface TweetCardVideoRect {
  x: number
  y: number
  w: number
  h: number
  radius: number
}

export interface TweetCardBackdrop {
  outW: number
  outH: number
  videoRect: TweetCardVideoRect
  canvas: OffscreenCanvas
}

export const TWEET_CARD_WIDTH = 1080
export const TWEET_CARD_HEIGHT = 1920

const TWEET_CARD_MIN_BITRATE = 850_000   // 850 kbps floor for crisp card text + video
const TWEET_CARD_MAX_BITRATE = 2_000_000 // 2.0 Mbps cap (~15-30 MB per 2-min clip)
const TWEET_CARD_DEFAULT_BITRATE = 1_500_000

/**
 * Choose a source-matched VBR H.264 target bitrate (bps) for 1080x1920 Tweet Cards.
 * Most of the 9:16 canvas is static black padding + static tweet chrome (encoded as
 * zero-cost skip macroblocks), so matching ~1.05x the source video's own bitrate
 * keeps 1080p text razor-sharp without bloating files 4-5x like QUALITY_HIGH (6 Mbps).
 */
export function computeTweetCardBitrate(sourceVideoBitrateBps?: number): number {
  if (typeof sourceVideoBitrateBps !== 'number' || !Number.isFinite(sourceVideoBitrateBps) || sourceVideoBitrateBps <= 0) {
    return TWEET_CARD_DEFAULT_BITRATE
  }
  const matched = Math.round((sourceVideoBitrateBps * 1.05) / 1000) * 1000
  return Math.max(TWEET_CARD_MIN_BITRATE, Math.min(TWEET_CARD_MAX_BITRATE, matched))
}

const FONT_STACK = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, "Segoe UI", Roboto, Helvetica, Arial, sans-serif'
const COLOR_BG = '#000000'
const COLOR_TEXT = '#e7e9ea'
const COLOR_MUTED = '#71767b'
const COLOR_BORDER = '#2f3336'
const COLOR_LINK = '#1d9bf0'

// Official X 24x24 / 22x22 SVG icon paths for 1:1 iOS dark-mode fidelity.
const SVG_X_LOGO =
  'M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z'
const SVG_VERIFIED_22 =
  'M20.396 11c-.018-.646-.215-1.275-.57-1.816-.354-.54-.852-.972-1.438-1.246.223-.607.27-1.264.14-1.897-.131-.634-.437-1.218-.882-1.687-.47-.445-1.053-.75-1.687-.882-.633-.13-1.29-.083-1.897.14-.273-.587-.704-1.086-1.245-1.44S11.647 1.62 11 1.604c-.646.017-1.273.213-1.813.568s-.969.854-1.24 1.44c-.608-.223-1.267-.272-1.902-.14-.635.13-1.22.436-1.69.882-.445.47-.749 1.055-.878 1.688-.13.633-.08 1.29.144 1.896-.587.274-1.087.705-1.443 1.245-.356.54-.555 1.17-.574 1.817.02.647.218 1.276.574 1.817.356.54.856.972 1.443 1.245-.224.606-.274 1.263-.144 1.896.13.634.433 1.218.877 1.688.47.443 1.054.747 1.687.878.633.132 1.29.084 1.897-.136.274.586.705 1.084 1.246 1.439.54.354 1.17.551 1.816.569.647-.016 1.276-.213 1.817-.567s.972-.854 1.245-1.44c.604.239 1.266.296 1.903.164.636-.132 1.22-.447 1.68-.907.46-.46.776-1.044.908-1.681s.075-1.299-.165-1.903c.586-.274 1.084-.705 1.439-1.246.354-.54.551-1.17.569-1.816zM9.662 14.85l-3.429-3.428 1.293-1.302 2.072 2.072 4.4-4.794 1.347 1.246z'
const SVG_REPLY_24 =
  'M1.751 10c0-4.42 3.584-8 8.005-8h4.366c4.49 0 8.129 3.64 8.129 8.13 0 2.96-1.607 5.68-4.196 7.11l-8.054 4.46v-3.69h-.067c-4.49.1-8.183-3.51-8.183-8.01zm8.005-6c-3.317 0-6.005 2.69-6.005 6 0 3.37 2.77 6.08 6.138 6.01l.351-.01h1.761v2.3l5.087-2.81c1.951-1.08 3.163-3.13 3.163-5.36 0-3.39-2.744-6.13-6.129-6.13H9.756z'
const SVG_REPOST_24 =
  'M4.5 3.88l4.432 4.14-1.364 1.46L5.5 7.55V16c0 1.1.896 2 2 2H13v2H7.5c-2.209 0-4-1.79-4-4V7.55L1.432 9.48.068 8.02 4.5 3.88zM16.5 6H11V4h5.5c2.209 0 4 1.79 4 4v8.45l2.068-1.93 1.364 1.46-4.432 4.14-4.432-4.14 1.364-1.46 2.068 1.93V8c0-1.1-.896-2-2-2z'
const SVG_HEART_OUTLINE_24 =
  'M16.697 5.5c-1.222-.06-2.679.51-3.89 2.16l-.805 1.09-.806-1.09C9.984 6.01 8.526 5.44 7.304 5.5c-1.243.07-2.349.78-2.91 1.91-.552 1.12-.633 2.78.479 4.82 1.074 1.97 3.257 4.27 7.129 6.61 3.87-2.34 6.052-4.64 7.126-6.61 1.111-2.04 1.03-3.7.477-4.82-.561-1.13-1.666-1.84-2.908-1.91zm4.187 7.69c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z'
const SVG_BOOKMARK_24 =
  'M4 4.5C4 3.12 5.119 2 6.5 2h11C18.881 2 20 3.12 20 4.5v18.44l-8-5.71-8 5.71V4.5zM6.5 4c-.276 0-.5.22-.5.5v14.56l6-4.29 6 4.29V4.5c0-.28-.224-.5-.5-.5h-11z'
const SVG_SHARE_24 =
  'M12 2.59l5.7 5.7-1.41 1.42L13 6.41V16h-2V6.41l-3.3 3.3-1.41-1.42L12 2.59zM21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L19 15h2z'

// Matches #hashtags (including CJK/Unicode tags like #恋とき) and @mentions.
const HIGHLIGHT_TOKEN_RE = /(#[\p{L}\p{N}_]+|@[A-Za-z0-9_]{1,15})/gu

/** Format engagement counts like X: 39, 114, 1K, 2.5K, 34K, 1.2M. */
export function formatCompactCount(n?: number): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return ''
  if (n >= 1_000_000) {
    const v = n / 1_000_000
    return v >= 10 ? `${Math.round(v)}M` : `${v.toFixed(1).replace(/\.0$/, '')}M`
  }
  if (n >= 1_000) {
    const v = n / 1_000
    return v >= 10 ? `${Math.round(v)}K` : `${v.toFixed(1).replace(/\.0$/, '')}K`
  }
  return String(Math.round(n))
}

/** Format an ISO/Twitter date into X's compact age label ("15h", "2d", "Dec 16"). */
export function formatRelativeTweetAge(createdAt?: string, nowMs = Date.now()): string {
  if (!createdAt) return ''
  const ts = Date.parse(createdAt)
  if (!Number.isFinite(ts)) return ''
  const diffSec = Math.max(1, Math.floor((nowMs - ts) / 1000))
  if (diffSec < 60) return `${diffSec}s`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 7) return `${diffDay}d`
  const d = new Date(ts)
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const sameYear = d.getUTCFullYear() === new Date(nowMs).getUTCFullYear()
  return sameYear
    ? `${months[d.getUTCMonth()]} ${d.getUTCDate()}`
    : `${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`
}

/**
 * Measure-aware word wrapper that preserves explicit newlines and gracefully
 * breaks overly long tokens so text never overflows the card column.
 */
export function wrapMeasuredLines(
  text: string,
  maxWidth: number,
  measure: (s: string) => number,
  maxLines = 8,
): string[] {
  const cleaned = text.replace(/\r\n/g, '\n').trim()
  if (!cleaned) return []
  const out: string[] = []
  const paragraphs = cleaned.split('\n')

  for (let p = 0; p < paragraphs.length; p++) {
    const para = paragraphs[p].trim()
    if (!para) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('')
      continue
    }
    const words = para.split(/\s+/)
    let line = ''
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word
      if (measure(candidate) <= maxWidth) {
        line = candidate
        continue
      }
      if (line) {
        out.push(line)
        line = ''
      }
      if (measure(word) <= maxWidth) {
        line = word
      } else {
        // Hard-break long URLs/handles cleanly by character
        let chunk = ''
        for (const ch of Array.from(word)) {
          if (measure(chunk + ch) <= maxWidth) {
            chunk += ch
          } else {
            if (chunk) out.push(chunk)
            chunk = ch
          }
        }
        line = chunk
      }
    }
    if (line) out.push(line)
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  if (out.length <= maxLines) return out

  const trimmed = out.slice(0, maxLines)
  let last = trimmed[maxLines - 1]
  while (last.length > 1 && measure(`${last}…`) > maxWidth) {
    last = last.slice(0, -1).trimEnd()
  }
  trimmed[maxLines - 1] = `${last}…`
  return trimmed
}

function truncateText(text: string, maxWidth: number, measure: (s: string) => number): string {
  if (measure(text) <= maxWidth) return text
  let s = text
  while (s.length > 1 && measure(`${s}…`) > maxWidth) {
    s = s.slice(0, -1)
  }
  return `${s.trimEnd()}…`
}

/** Paint a single line of tweet text, coloring #hashtags and @mentions in X blue (#1d9bf0). */
function drawTweetTextLine(
  ctx: OffscreenCanvasRenderingContext2D,
  line: string,
  x: number,
  y: number,
) {
  if (!line) return
  HIGHLIGHT_TOKEN_RE.lastIndex = 0
  let cursor = x
  let lastIdx = 0
  let match: RegExpExecArray | null
  while ((match = HIGHLIGHT_TOKEN_RE.exec(line)) !== null) {
    // Only highlight @mentions when preceded by start-of-line or whitespace (not emails)
    const token = match[0]
    const prevChar = match.index > 0 ? line[match.index - 1] : ' '
    if (token.startsWith('@') && !/[\s(\["'“‘]/.test(prevChar)) {
      continue
    }
    if (match.index > lastIdx) {
      const plain = line.slice(lastIdx, match.index)
      ctx.fillStyle = COLOR_TEXT
      ctx.fillText(plain, cursor, y)
      cursor += ctx.measureText(plain).width
    }
    ctx.fillStyle = COLOR_LINK
    ctx.fillText(token, cursor, y)
    cursor += ctx.measureText(token).width
    lastIdx = match.index + token.length
  }
  if (lastIdx < line.length) {
    ctx.fillStyle = COLOR_TEXT
    ctx.fillText(line.slice(lastIdx), cursor, y)
  }
}

/** Trace a rounded rectangle path on a 2D canvas context. */
export function traceRoundedRect(
  ctx: OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.lineTo(x + w - rad, y)
  ctx.arcTo(x + w, y, x + w, y + rad, rad)
  ctx.lineTo(x + w, y + h - rad)
  ctx.arcTo(x + w, y + h, x + w - rad, y + h, rad)
  ctx.lineTo(x + rad, y + h)
  ctx.arcTo(x, y + h, x, y + h - rad, rad)
  ctx.lineTo(x, y + rad)
  ctx.arcTo(x, y, x + rad, y, rad)
  ctx.closePath()
}

async function fetchAvatarBitmap(url?: string): Promise<ImageBitmap | null> {
  if (!url) return null
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 4500)
  try {
    const res = await fetch(url, { referrerPolicy: 'no-referrer', signal: ac.signal })
    if (!res.ok) return null
    const blob = await res.blob()
    return await createImageBitmap(blob)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function drawAvatar(
  ctx: OffscreenCanvasRenderingContext2D,
  bitmap: ImageBitmap | null,
  fallbackLabel: string,
  x: number,
  y: number,
  size: number,
  square: boolean,
) {
  ctx.save()
  if (square) {
    traceRoundedRect(ctx, x, y, size, size, Math.round(size * 0.16))
  } else {
    ctx.beginPath()
    ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2)
  }
  ctx.clip()

  if (bitmap) {
    // Center-crop square to avoid stretching non-square profile photos
    const sw = bitmap.width
    const sh = bitmap.height
    const side = Math.min(sw, sh)
    ctx.drawImage(bitmap, (sw - side) / 2, (sh - side) / 2, side, side, x, y, size, size)
  } else {
    ctx.fillStyle = '#1d2b3a'
    ctx.fillRect(x, y, size, size)
    const initial = (fallbackLabel.replace(/^@/, '').trim()[0] || 'X').toUpperCase()
    ctx.fillStyle = '#e7e9ea'
    ctx.font = `700 ${Math.round(size * 0.46)}px ${FONT_STACK}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(initial, x + size / 2, y + size / 2 + 2)
  }
  ctx.restore()

  // Subtle 1px dark rim so black avatars still read cleanly on pure black
  ctx.save()
  if (square) {
    traceRoundedRect(ctx, x, y, size, size, Math.round(size * 0.16))
  } else {
    ctx.beginPath()
    ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2)
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.12)'
  ctx.lineWidth = 1.5
  ctx.stroke()
  ctx.restore()
}

function drawSvgPath(
  ctx: OffscreenCanvasRenderingContext2D,
  d: string,
  viewBoxSize: number,
  x: number,
  y: number,
  size: number,
  color: string,
) {
  if (typeof Path2D === 'undefined') return
  ctx.save()
  ctx.translate(x, y)
  const scale = size / viewBoxSize
  ctx.scale(scale, scale)
  ctx.fillStyle = color
  ctx.fill(new Path2D(d))
  ctx.restore()
}

function drawVerifiedBadge(
  ctx: OffscreenCanvasRenderingContext2D,
  type: TweetVerifiedType,
  x: number,
  y: number,
  size: number,
) {
  const fill = type === 'gold' ? '#e2b719' : type === 'gray' ? '#829aab' : '#1d9bf0'
  drawSvgPath(ctx, SVG_VERIFIED_22, 22, x, y, size, fill)
}

/** X's crisp Grok slashed-circle mark (used in "Translated from ..." & bottom bar). */
function drawGrokIcon(
  ctx: OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  color: string,
) {
  ctx.save()
  ctx.translate(x, y)
  const s = size / 24
  ctx.scale(s, s)
  ctx.strokeStyle = color
  ctx.lineWidth = 2.05
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  // Open ring with subtle upper-right gap where the diagonal slash exits
  ctx.beginPath()
  ctx.arc(12, 12, 7.6, -0.32 * Math.PI, 1.52 * Math.PI)
  ctx.stroke()

  // Diagonal slash cutting cleanly from bottom-left to top-right
  ctx.beginPath()
  ctx.moveTo(4.0, 20.0)
  ctx.lineTo(20.0, 4.0)
  ctx.stroke()

  ctx.restore()
}

function drawEngagementIcon(
  ctx: OffscreenCanvasRenderingContext2D,
  kind: 'reply' | 'repost' | 'like' | 'grok' | 'bookmark' | 'share',
  x: number,
  y: number,
  size: number,
  color: string,
) {
  switch (kind) {
    case 'reply':
      drawSvgPath(ctx, SVG_REPLY_24, 24, x, y, size, color)
      return
    case 'repost':
      drawSvgPath(ctx, SVG_REPOST_24, 24, x, y, size, color)
      return
    case 'like':
      drawSvgPath(ctx, SVG_HEART_OUTLINE_24, 24, x, y, size, color)
      return
    case 'grok':
      drawGrokIcon(ctx, x, y, size, color)
      return
    case 'bookmark':
      drawSvgPath(ctx, SVG_BOOKMARK_24, 24, x, y, size, color)
      return
    case 'share':
      drawSvgPath(ctx, SVG_SHARE_24, 24, x, y, size, color)
      return
  }
}

/**
 * Pre-render the complete static 1080x1920 X iOS dark-mode Tweet Card backdrop
 * and compute the exact rounded rectangle where each video frame should be stamped.
 */
export async function renderTweetCardBackdrop(
  srcW: number,
  srcH: number,
  options: TweetCardRenderOptions,
): Promise<TweetCardBackdrop> {
  const { meta, showStats, translate = true } = options
  const outW = TWEET_CARD_WIDTH
  const outH = TWEET_CARD_HEIGHT

  // Fetch avatars in parallel (never fails card render if CDN is slow/blocked)
  const [mainAvatar, quoteAvatar] = await Promise.all([
    fetchAvatarBitmap(meta.avatarUrl),
    meta.quote?.avatarUrl ? fetchAvatarBitmap(meta.quote.avatarUrl) : Promise.resolve(null),
  ])

  const canvas = new OffscreenCanvas(outW, outH)
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('Failed to create 2D context for Tweet Card')

  // Pixel-calibrated 1:1 X iOS dark-mode geometry at 1080px canvas width
  const padX = 24
  const padRight = 26
  const avatarSize = 126
  const gutter = 24
  const contentX = padX + avatarSize + gutter // 174
  const contentW = outW - contentX - padRight // 880

  const headerH = 52
  const useMainTranslation = Boolean(translate && meta.translatedText)
  const effectiveMainText = useMainTranslation ? meta.translatedText! : (meta.text || '')
  const translationRowH = useMainTranslation ? 48 : 0

  const bodyFontSize = 46
  const bodyLineH = 58
  const bodyFont = `400 ${bodyFontSize}px ${FONT_STACK}`

  ctx.font = bodyFont
  const mainTextLines = wrapMeasuredLines(effectiveMainText, contentW, (s) => ctx.measureText(s).width, 6)
  const mainTextH = mainTextLines.length > 0 ? mainTextLines.length * bodyLineH + 10 : 0
  const headerAndTextH = Math.max(
    avatarSize,
    headerH + (translationRowH > 0 ? translationRowH + 8 : 0) + mainTextH,
  )

  // Quoted tweet text metrics (calibrated 1:1 to real X quote box)
  const quotePad = 36
  const quoteHeaderH = 54
  const quoteFontSize = 44
  const quoteLineH = 56
  const quoteTextFont = `400 ${quoteFontSize}px ${FONT_STACK}`
  const useQuoteTranslation = Boolean(translate && meta.quote?.translatedText)
  const effectiveQuoteText = meta.quote
    ? (useQuoteTranslation ? meta.quote.translatedText! : (meta.quote.text || ''))
    : ''
  const quoteTransRowH = useQuoteTranslation ? 46 : 0

  let quoteLines: string[] = []
  let quoteNonVideoH = 0
  if (meta.quote) {
    ctx.font = quoteTextFont
    quoteLines = wrapMeasuredLines(
      effectiveQuoteText,
      contentW - quotePad * 2,
      (s) => ctx.measureText(s).width,
      4,
    )
    quoteNonVideoH =
      quotePad * 2 +
      quoteHeaderH +
      (quoteTransRowH > 0 ? quoteTransRowH + 18 : 0) +
      (quoteLines.length > 0 ? 18 + quoteLines.length * quoteLineH : 0)
  }

  const hasAnyStat = showStats && (
    (meta.replies ?? 0) > 0 || (meta.retweets ?? 0) > 0 || (meta.likes ?? 0) > 0
  )
  const statsBarH = hasAnyStat ? 78 : 0

  // Reserve generous pure-black top & bottom margins (>= 96px each)
  const minVerticalPad = 96
  const videoSlotW = meta.videoInQuote && meta.quote ? contentW - quotePad * 2 : contentW
  const videoTopGap = 24
  const quoteGap = !meta.videoInQuote && meta.quote ? 24 : 0
  const quoteVideoGap = meta.videoInQuote && meta.quote ? 24 : 0

  const chromeH =
    headerAndTextH +
    videoTopGap +
    quoteGap +
    quoteVideoGap +
    quoteNonVideoH +
    statsBarH

  const maxVideoH = Math.max(360, Math.min(1100, outH - minVerticalPad * 2 - chromeH))
  const safeSrcW = Math.max(2, srcW || 1280)
  const safeSrcH = Math.max(2, srcH || 720)
  const aspect = safeSrcW / safeSrcH

  let drawW = videoSlotW
  let drawH = Math.round(drawW / aspect)
  if (drawH > maxVideoH) {
    drawH = maxVideoH
    drawW = Math.round(drawH * aspect)
  }
  // Keep even dimensions for clean H.264 chroma alignment
  drawW = Math.max(2, Math.floor(drawW / 2) * 2)
  drawH = Math.max(2, Math.floor(drawH / 2) * 2)

  const totalCardH = chromeH + drawH
  const startY = Math.max(minVerticalPad, Math.floor((outH - totalCardH) / 2))
  const videoRadius = 32

  // 1. Pure black 9:16 background (top & bottom padding)
  ctx.fillStyle = COLOR_BG
  ctx.fillRect(0, 0, outW, outH)

  // 2. Main author avatar (126x126 at x=24)
  drawAvatar(
    ctx,
    mainAvatar,
    meta.authorName || meta.authorHandle,
    padX,
    startY,
    avatarSize,
    meta.verifiedType === 'gold',
  )

  // 3. Top-right official X logo (50px SVG box -> ~44px visual glyph)
  const xLogoSize = 50
  const xLogoX = outW - padRight - xLogoSize + 3
  drawSvgPath(ctx, SVG_X_LOGO, 24, xLogoX, startY - 2, xLogoSize, COLOR_TEXT)

  // 4. Author header line: Display Name [verified] @handle · 10h
  const headerBaselineY = startY + 42
  const maxHeaderRight = xLogoX - 20
  let cursorX = contentX

  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  ctx.font = `700 46px ${FONT_STACK}`
  ctx.fillStyle = COLOR_TEXT
  const badgeSize = 44
  const badgeRoom = meta.verifiedType ? badgeSize + 10 : 0
  const maxNameW = Math.max(160, maxHeaderRight - cursorX - badgeRoom - 170)
  const drawnName = truncateText(meta.authorName || 'X', maxNameW, (s) => ctx.measureText(s).width)
  ctx.fillText(drawnName, cursorX, headerBaselineY)
  cursorX += ctx.measureText(drawnName).width

  if (meta.verifiedType) {
    drawVerifiedBadge(ctx, meta.verifiedType, cursorX + 8, headerBaselineY - 36, badgeSize)
    cursorX += badgeSize + 16
  } else {
    cursorX += 12
  }

  const age = formatRelativeTweetAge(meta.createdAt)
  const metaTail = [meta.authorHandle, age].filter(Boolean).join(' · ')
  if (metaTail && cursorX < maxHeaderRight - 40) {
    ctx.font = `400 44px ${FONT_STACK}`
    ctx.fillStyle = COLOR_MUTED
    const drawnMeta = truncateText(metaTail, maxHeaderRight - cursorX, (s) => ctx.measureText(s).width)
    ctx.fillText(drawnMeta, cursorX, headerBaselineY)
  }

  // 5. Optional Grok "Translated from <Language>" line (1:1 X iOS)
  let flowY = startY + headerH
  if (useMainTranslation) {
    flowY += 8
    const grokSize = 36
    drawGrokIcon(ctx, contentX, flowY + 3, grokSize, COLOR_MUTED)
    ctx.font = `400 38px ${FONT_STACK}`
    ctx.fillStyle = COLOR_MUTED
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    const label = meta.translatedFrom
      ? `Translated from ${meta.translatedFrom}`
      : 'Translated by Grok'
    ctx.fillText(label, contentX + grokSize + 10, flowY + 2)
    flowY += translationRowH
  }

  // 6. Main tweet caption text (with X-blue #hashtags & @mentions)
  if (mainTextLines.length > 0) {
    flowY += 10
    ctx.font = bodyFont
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    for (const line of mainTextLines) {
      drawTweetTextLine(ctx, line, contentX, flowY)
      flowY += bodyLineH
    }
  }
  flowY = Math.max(flowY, startY + avatarSize)

  // Helper to paint the quoted tweet card
  const paintQuoteBox = (boxY: number, includeVideoInside: boolean): { bottomY: number; videoRect?: TweetCardVideoRect } => {
    const q = meta.quote!
    const qBoxH = quoteNonVideoH + (includeVideoInside ? quoteVideoGap + drawH : 0)
    ctx.save()
    traceRoundedRect(ctx, contentX, boxY, contentW, qBoxH, 32)
    ctx.fillStyle = '#000000'
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = COLOR_BORDER
    ctx.stroke()
    ctx.restore()

    const qInnerX = contentX + quotePad
    const qInnerW = contentW - quotePad * 2
    let qY = boxY + quotePad

    const qAvatarSize = 52
    drawAvatar(ctx, quoteAvatar, q.authorName || q.authorHandle, qInnerX, qY, qAvatarSize, q.verifiedType === 'gold')

    let qx = qInnerX + qAvatarSize + 14
    const qRight = contentX + contentW - quotePad
    const qBaseline = qY + 41
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    ctx.font = `700 44px ${FONT_STACK}`
    ctx.fillStyle = COLOR_TEXT
    const qBadgeSize = 40
    const qBadgeRoom = q.verifiedType ? qBadgeSize + 10 : 0
    const qName = truncateText(q.authorName || 'X', Math.max(140, qRight - qx - qBadgeRoom - 140), (s) => ctx.measureText(s).width)
    ctx.fillText(qName, qx, qBaseline)
    qx += ctx.measureText(qName).width

    if (q.verifiedType) {
      drawVerifiedBadge(ctx, q.verifiedType, qx + 7, qBaseline - 33, qBadgeSize)
      qx += qBadgeSize + 14
    } else {
      qx += 12
    }

    const qAge = formatRelativeTweetAge(q.createdAt)
    const qTail = [q.authorHandle, qAge].filter(Boolean).join(' · ')
    if (qTail && qx < qRight - 30) {
      ctx.font = `400 42px ${FONT_STACK}`
      ctx.fillStyle = COLOR_MUTED
      ctx.fillText(truncateText(qTail, qRight - qx, (s) => ctx.measureText(s).width), qx, qBaseline)
    }

    qY += quoteHeaderH
    if (useQuoteTranslation) {
      qY += 18
      const qGrokSize = 36
      drawGrokIcon(ctx, qInnerX, qY + 2, qGrokSize, COLOR_MUTED)
      ctx.font = `400 37px ${FONT_STACK}`
      ctx.fillStyle = COLOR_MUTED
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      const qLabel = q.translatedFrom ? `Translated from ${q.translatedFrom}` : 'Translated by Grok'
      ctx.fillText(qLabel, qInnerX + qGrokSize + 10, qY + 2)
      qY += quoteTransRowH
    }

    if (quoteLines.length > 0) {
      qY += 18
      ctx.font = quoteTextFont
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      for (const line of quoteLines) {
        drawTweetTextLine(ctx, line, qInnerX, qY)
        qY += quoteLineH
      }
    }

    let vRect: TweetCardVideoRect | undefined
    if (includeVideoInside) {
      qY += quoteVideoGap
      const vx = qInnerX + Math.floor((qInnerW - drawW) / 2)
      vRect = { x: vx, y: qY, w: drawW, h: drawH, radius: 26 }
      ctx.save()
      traceRoundedRect(ctx, vx - 1, qY - 1, drawW + 2, drawH + 2, 27)
      ctx.strokeStyle = COLOR_BORDER
      ctx.lineWidth = 1.5
      ctx.stroke()
      ctx.restore()
    }

    return { bottomY: boxY + qBoxH, videoRect: vRect }
  }

  // 7. Position video slot + optional quote card
  let videoRect: TweetCardVideoRect
  if (meta.videoInQuote && meta.quote) {
    const res = paintQuoteBox(flowY + videoTopGap, true)
    videoRect = res.videoRect!
    flowY = res.bottomY
  } else {
    const vx = contentX + Math.floor((contentW - drawW) / 2)
    const vy = flowY + videoTopGap
    videoRect = { x: vx, y: vy, w: drawW, h: drawH, radius: videoRadius }
    // Subtle rounded border drawn 1px outside the video clip rect
    ctx.save()
    traceRoundedRect(ctx, vx - 1, vy - 1, drawW + 2, drawH + 2, videoRadius + 1)
    ctx.strokeStyle = COLOR_BORDER
    ctx.lineWidth = 1.5
    ctx.stroke()
    ctx.restore()
    flowY = vy + drawH

    if (meta.quote) {
      const res = paintQuoteBox(flowY + quoteGap, false)
      flowY = res.bottomY
    }
  }

  // 8. Official 6-icon X iOS engagement bar (52px SVG box -> 43px actual glyph, 39px counts)
  if (hasAnyStat) {
    const barY = flowY + 22
    const iconBox = 52
    // Exact horizontal centers measured from real X iOS at 1080w (contentX=174..1054)
    const slots: Array<{
      kind: 'reply' | 'repost' | 'like' | 'grok' | 'bookmark' | 'share'
      x: number
      label: string
      gap: number
    }> = [
      { kind: 'reply', x: contentX - 3, label: formatCompactCount(meta.replies), gap: 10 },
      { kind: 'repost', x: contentX + 206, label: formatCompactCount(meta.retweets), gap: 10 },
      { kind: 'like', x: contentX + 414, label: formatCompactCount(meta.likes), gap: 10 },
      { kind: 'grok', x: contentX + 624, label: '', gap: 0 },
      { kind: 'bookmark', x: contentX + 726, label: '', gap: 0 },
      { kind: 'share', x: contentX + contentW - iconBox + 4, label: '', gap: 0 },
    ]

    ctx.font = `400 39px ${FONT_STACK}`
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'

    for (const it of slots) {
      drawEngagementIcon(ctx, it.kind, it.x, barY, iconBox, COLOR_MUTED)
      if (it.label) {
        ctx.fillStyle = COLOR_MUTED
        ctx.fillText(it.label, it.x + iconBox + it.gap, barY + iconBox / 2 + 2)
      }
    }
  }

  // Release temporary ImageBitmaps promptly
  try { mainAvatar?.close() } catch {}
  try { quoteAvatar?.close() } catch {}

  return { outW, outH, videoRect, canvas }
}
