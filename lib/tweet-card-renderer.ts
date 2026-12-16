// Pixel-accurate X (Twitter) dark-mode 9:16 (1080x1920) Tweet Card compositor
// for in-browser WebCodecs video encoding.
//
// Renders the entire static card chrome ONCE onto a 1080x1920 OffscreenCanvas
// (black top/bottom padding, circular/square avatar, display name, blue/gold
// verified badge, @handle · relative time, X logo, wrapped tweet text, optional
// quoted tweet box, and optional engagement bar) and returns the exact rounded
// video rectangle so the encode loop simply clips and stamps each video frame.

import type { TweetCardMeta, TweetVerifiedType } from './twitter-fast'

export interface TweetCardRenderOptions {
  meta: TweetCardMeta
  showStats: boolean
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

const FONT_STACK = 'system-ui, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, Helvetica, Arial, sans-serif'
const COLOR_BG = '#000000'
const COLOR_TEXT = '#e7e9ea'
const COLOR_MUTED = '#71767b'
const COLOR_BORDER = '#2f3336'
const COLOR_LIKE = '#f91880'

/** Format engagement counts like X: 53, 259, 3.3K, 1.2M. */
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
  maxLines: number,
): string[] {
  const cleaned = (text || '').trim()
  if (!cleaned) return []

  const out: string[] = []
  const paragraphs = cleaned.split(/\r?\n/)

  for (const para of paragraphs) {
    const trimmed = para.trim()
    if (!trimmed) {
      if (out.length > 0 && out.length < maxLines) out.push('')
      continue
    }
    const words = trimmed.split(/\s+/)
    let line = ''

    for (const word of words) {
      if (out.length >= maxLines) break
      const candidate = line ? `${line} ${word}` : word
      if (measure(candidate) <= maxWidth) {
        line = candidate
      } else {
        if (line) {
          out.push(line)
          if (out.length >= maxLines) {
            line = ''
            break
          }
        }
        // Handle single very long token (URL / hashtag)
        if (measure(word) > maxWidth) {
          let chunk = ''
          for (const ch of Array.from(word)) {
            if (measure(chunk + ch) > maxWidth && chunk) {
              out.push(chunk)
              if (out.length >= maxLines) {
                chunk = ''
                break
              }
              chunk = ch
            } else {
              chunk += ch
            }
          }
          line = chunk
        } else {
          line = word
        }
      }
    }

    if (line && out.length < maxLines) {
      out.push(line)
    }
    if (out.length >= maxLines) break
  }

  // Ellipsize final line if input was truncated
  if (out.length === maxLines) {
    const joinedOut = out.join(' ').replace(/\s+/g, ' ').trim()
    const joinedIn = cleaned.replace(/\s+/g, ' ').trim()
    if (joinedOut.length < joinedIn.length) {
      let last = out[maxLines - 1]
      while (last.length > 1 && measure(last + '…') > maxWidth) {
        last = last.slice(0, -1)
      }
      out[maxLines - 1] = last.trimEnd() + '…'
    }
  }

  return out
}

function truncateText(text: string, maxWidth: number, measure: (s: string) => number): string {
  if (measure(text) <= maxWidth) return text
  let s = text
  while (s.length > 1 && measure(s + '…') > maxWidth) {
    s = s.slice(0, -1)
  }
  return s.trimEnd() + '…'
}

/** Draw a rounded rectangle path compatible with every OffscreenCanvas implementation. */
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

async function loadAvatarBitmap(avatarUrl?: string): Promise<ImageBitmap | null> {
  if (!avatarUrl) return null
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 3500)
  try {
    const res = await fetch(avatarUrl, { referrerPolicy: 'no-referrer', signal: ac.signal })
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
  fallbackName: string,
  x: number,
  y: number,
  size: number,
  square: boolean,
) {
  ctx.save()
  if (square) {
    traceRoundedRect(ctx, x, y, size, size, Math.round(size * 0.2))
  } else {
    ctx.beginPath()
    ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2)
    ctx.closePath()
  }
  ctx.clip()

  if (bitmap) {
    // Center-crop image into square avatar box
    const sw = bitmap.width
    const sh = bitmap.height
    const side = Math.min(sw, sh)
    const sx = (sw - side) / 2
    const sy = (sh - side) / 2
    ctx.drawImage(bitmap, sx, sy, side, side, x, y, size, size)
  } else {
    ctx.fillStyle = '#202327'
    ctx.fillRect(x, y, size, size)
    const initial = (fallbackName.replace(/^@/, '').trim()[0] || 'X').toUpperCase()
    ctx.fillStyle = COLOR_TEXT
    ctx.font = `700 ${Math.round(size * 0.48)}px ${FONT_STACK}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(initial, x + size / 2, y + size / 2 + 1)
  }
  ctx.restore()

  // Subtle 1px edge ring so dark avatars don't melt into pure black background
  ctx.save()
  ctx.strokeStyle = 'rgba(255,255,255,0.12)'
  ctx.lineWidth = 1.5
  if (square) {
    traceRoundedRect(ctx, x, y, size, size, Math.round(size * 0.2))
  } else {
    ctx.beginPath()
    ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2)
  }
  ctx.stroke()
  ctx.restore()
}

function drawVerifiedBadge(
  ctx: OffscreenCanvasRenderingContext2D,
  type: TweetVerifiedType,
  cx: number,
  cy: number,
  size: number,
) {
  const fill = type === 'gold' ? '#e8b923' : type === 'gray' ? '#829aab' : '#1d9bf0'
  const rOuter = size * 0.5
  const rInner = size * 0.39
  const spikes = 8

  ctx.save()
  ctx.beginPath()
  for (let i = 0; i < spikes * 2; i++) {
    const r = i % 2 === 0 ? rOuter : rInner
    const angle = (i * Math.PI) / spikes - Math.PI / 2
    const px = cx + Math.cos(angle) * r
    const py = cy + Math.sin(angle) * r
    if (i === 0) ctx.moveTo(px, py)
    else ctx.lineTo(px, py)
  }
  ctx.closePath()
  ctx.fillStyle = fill
  ctx.fill()

  // Crisp inner checkmark
  ctx.beginPath()
  ctx.strokeStyle = type === 'gold' ? '#000000' : '#ffffff'
  ctx.lineWidth = Math.max(2.2, size * 0.11)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.moveTo(cx - size * 0.19, cy + size * 0.02)
  ctx.lineTo(cx - size * 0.04, cy + size * 0.17)
  ctx.lineTo(cx + size * 0.22, cy - size * 0.15)
  ctx.stroke()
  ctx.restore()
}

function drawXLogo(ctx: OffscreenCanvasRenderingContext2D, x: number, y: number, size: number) {
  ctx.save()
  ctx.translate(x, y)
  const s = size / 24
  ctx.scale(s, s)
  const p = new Path2D(
    'M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z',
  )
  ctx.fillStyle = COLOR_TEXT
  ctx.fill(p)
  ctx.restore()
}

function drawEngagementIcon(
  ctx: OffscreenCanvasRenderingContext2D,
  kind: 'reply' | 'retweet' | 'like' | 'bookmark' | 'share',
  x: number,
  y: number,
  size: number,
  color: string,
) {
  ctx.save()
  ctx.translate(x, y)
  const s = size / 24
  ctx.scale(s, s)
  let pathStr = ''
  if (kind === 'reply') {
    pathStr = 'M1.751 10c0-4.42 3.584-8 8.005-8h4.366c4.49 0 8.129 3.64 8.129 8.13 0 2.96-1.607 5.68-4.196 7.11l-8.054 4.46v-3.69h-.067c-4.49.1-8.183-3.51-8.183-8.01zm8.005-6c-3.317 0-6.005 2.69-6.005 6 0 3.37 2.77 6.08 6.138 6.01l.351-.01h1.761v2.3l5.087-2.81c1.951-1.08 3.163-3.13 3.163-5.36 0-3.39-2.744-6.13-6.129-6.13H9.756z'
  } else if (kind === 'retweet') {
    pathStr = 'M4.5 3.88l4.432 4.14-1.364 1.46L5.5 7.55V16c0 1.1.896 2 2 2H13v2H7.5c-2.209 0-4-1.79-4-4V7.55L1.432 9.48.068 8.02 4.5 3.88zM16.5 6H11V4h5.5c2.209 0 4 1.79 4 4v8.45l2.068-1.93 1.364 1.46-4.432 4.14-4.432-4.14 1.364-1.46 2.068 1.93V8c0-1.1-.896-2-2-2z'
  } else if (kind === 'like') {
    pathStr = 'M20.884 13.19c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z'
  } else if (kind === 'bookmark') {
    pathStr = 'M4 4.5C4 3.12 5.119 2 6.5 2h11C18.881 2 20 3.12 20 4.5v18.44l-8-5.71-8 5.71V4.5zM6.5 4c-.276 0-.5.22-.5.5v14.56l6-4.29 6 4.29V4.5c0-.28-.224-.5-.5-.5h-11z'
  } else {
    pathStr = 'M12 2.59l5.7 5.7-1.41 1.42L13 6.41V16h-2V6.41l-3.3 3.3-1.41-1.42L12 2.59zM21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L19 15h2z'
  }
  ctx.fillStyle = color
  ctx.fill(new Path2D(pathStr))
  ctx.restore()
}

/**
 * Render the complete static 1080x1920 X dark-mode Tweet Card backdrop once
 * and return the rounded video slot rectangle for per-frame compositing.
 */
export async function renderTweetCardBackdrop(
  srcW: number,
  srcH: number,
  options: TweetCardRenderOptions,
): Promise<TweetCardBackdrop> {
  const outW = TWEET_CARD_WIDTH
  const outH = TWEET_CARD_HEIGHT
  const canvas = new OffscreenCanvas(outW, outH)
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: false })
  if (!ctx) throw new Error('Failed to initialize 2D context for Tweet Card')

  const { meta, showStats } = options
  const [mainAvatar, quoteAvatar] = await Promise.all([
    loadAvatarBitmap(meta.avatarUrl),
    loadAvatarBitmap(meta.quote?.avatarUrl),
  ])

  const padX = 48
  const avatarSize = 86
  const avatarGap = 24
  const contentX = padX + avatarSize + avatarGap // 158
  const contentW = outW - contentX - padX // 874
  const videoRadius = 26

  // Measure outer tweet caption
  const bodyFont = `400 35px ${FONT_STACK}`
  const bodyLineH = 46
  ctx.font = bodyFont
  const mainTextLines = wrapMeasuredLines(meta.text, contentW, (s) => ctx.measureText(s).width, 6)

  // Measure quote card text (if present)
  const quotePad = 26
  const quoteTextFont = `400 32px ${FONT_STACK}`
  const quoteLineH = 42
  const quoteHeaderH = 44
  let quoteLines: string[] = []
  if (meta.quote) {
    ctx.font = quoteTextFont
    quoteLines = wrapMeasuredLines(meta.quote.text, contentW - quotePad * 2, (s) => ctx.measureText(s).width, 5)
  }

  const hasAnyStat = showStats && (
    (meta.replies !== undefined && meta.replies > 0) ||
    (meta.retweets !== undefined && meta.retweets > 0) ||
    (meta.likes !== undefined && meta.likes > 0)
  )
  const statsRowH = hasAnyStat ? 62 : 0

  // Estimate non-video height so we can cap tall portrait videos cleanly and
  // guarantee generous black padding on top & bottom.
  const headerH = 46
  const textBlockH = mainTextLines.length > 0 ? 12 + mainTextLines.length * bodyLineH : 0
  const quoteNonVideoH = meta.quote
    ? quotePad * 2 + quoteHeaderH + (quoteLines.length > 0 ? 12 + quoteLines.length * quoteLineH : 0)
    : 0
  const chromeHeight = headerH + textBlockH + (meta.quote ? 24 + quoteNonVideoH : 0) + (hasAnyStat ? 26 + statsRowH : 0)
  const minVerticalPadding = 180 // >= 90px black padding top and bottom
  const maxVideoH = Math.max(420, Math.min(meta.quote ? 880 : 1080, outH - minVerticalPadding - chromeHeight))

  const videoSlotMaxW = meta.videoInQuote && meta.quote ? (contentW - quotePad * 2) : contentW
  const srcAspect = Math.max(0.25, Math.min(4, (srcW || 16) / (srcH || 9)))

  let drawW = videoSlotMaxW
  let drawH = Math.round(drawW / srcAspect)
  if (drawH > maxVideoH) {
    drawH = maxVideoH
    drawW = Math.round(drawH * srcAspect)
  }
  // Keep even pixel dimensions for crisp H.264 macroblocks
  drawW = Math.max(120, Math.floor(drawW / 2) * 2)
  drawH = Math.max(120, Math.floor(drawH / 2) * 2)

  // Compute exact total card height & vertically center on the 1080x1920 black canvas
  let totalCardH = Math.max(avatarSize, headerH + textBlockH)
  if (meta.videoInQuote && meta.quote) {
    const qBoxH = quoteNonVideoH + 18 + drawH
    totalCardH += 22 + qBoxH
  } else {
    totalCardH += 22 + drawH
    if (meta.quote) {
      totalCardH += 24 + quoteNonVideoH
    }
  }
  if (hasAnyStat) {
    totalCardH += 26 + statsRowH
  }

  const startY = Math.max(90, Math.round((outH - totalCardH) / 2))

  // 1. Pure black 9:16 canvas background
  ctx.fillStyle = COLOR_BG
  ctx.fillRect(0, 0, outW, outH)

  // 2. Main author avatar
  drawAvatar(
    ctx,
    mainAvatar,
    meta.authorName || meta.authorHandle,
    padX,
    startY,
    avatarSize,
    meta.verifiedType === 'gold',
  )

  // 3. Top-right X logo
  const xLogoSize = 36
  const xLogoX = outW - padX - xLogoSize
  drawXLogo(ctx, xLogoX, startY + 2, xLogoSize)

  // 4. Author header line: Display Name [badge] @handle · 15h
  const headerBaselineY = startY + 34
  const maxHeaderRight = xLogoX - 24
  let cursorX = contentX

  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  ctx.font = `700 34px ${FONT_STACK}`
  ctx.fillStyle = COLOR_TEXT
  const badgeRoom = meta.verifiedType ? 40 : 0
  const maxNameW = Math.max(140, maxHeaderRight - cursorX - badgeRoom - 140)
  const drawnName = truncateText(meta.authorName || 'X', maxNameW, (s) => ctx.measureText(s).width)
  ctx.fillText(drawnName, cursorX, headerBaselineY)
  cursorX += ctx.measureText(drawnName).width

  if (meta.verifiedType) {
    drawVerifiedBadge(ctx, meta.verifiedType, cursorX + 22, headerBaselineY - 11, 30)
    cursorX += 44
  } else {
    cursorX += 10
  }

  const age = formatRelativeTweetAge(meta.createdAt)
  const metaTail = [meta.authorHandle, age].filter(Boolean).join(' · ')
  if (metaTail && cursorX < maxHeaderRight - 40) {
    ctx.font = `400 31px ${FONT_STACK}`
    ctx.fillStyle = COLOR_MUTED
    const drawnMeta = truncateText(metaTail, maxHeaderRight - cursorX, (s) => ctx.measureText(s).width)
    ctx.fillText(drawnMeta, cursorX, headerBaselineY)
  }

  // 5. Main tweet caption text
  let flowY = startY + headerH
  if (mainTextLines.length > 0) {
    flowY += 10
    ctx.font = bodyFont
    ctx.fillStyle = COLOR_TEXT
    ctx.textBaseline = 'top'
    for (const line of mainTextLines) {
      if (line) ctx.fillText(line, contentX, flowY)
      flowY += bodyLineH
    }
  }
  flowY = Math.max(flowY, startY + avatarSize)

  // Helper to paint the quoted tweet card
  const paintQuoteBox = (boxY: number, includeVideoInside: boolean): { bottomY: number; videoRect?: TweetCardVideoRect } => {
    const q = meta.quote!
    const qBoxH = quoteNonVideoH + (includeVideoInside ? 18 + drawH : 0)
    ctx.save()
    traceRoundedRect(ctx, contentX, boxY, contentW, qBoxH, 28)
    ctx.fillStyle = '#000000'
    ctx.fill()
    ctx.lineWidth = 2
    ctx.strokeStyle = COLOR_BORDER
    ctx.stroke()
    ctx.restore()

    const qInnerX = contentX + quotePad
    const qInnerW = contentW - quotePad * 2
    let qY = boxY + quotePad

    const qAvatarSize = 40
    drawAvatar(ctx, quoteAvatar, q.authorName || q.authorHandle, qInnerX, qY, qAvatarSize, q.verifiedType === 'gold')

    let qx = qInnerX + qAvatarSize + 14
    const qRight = contentX + contentW - quotePad
    const qBaseline = qY + 30
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    ctx.font = `700 30px ${FONT_STACK}`
    ctx.fillStyle = COLOR_TEXT
    const qBadgeRoom = q.verifiedType ? 36 : 0
    const qName = truncateText(q.authorName || 'X', Math.max(120, qRight - qx - qBadgeRoom - 110), (s) => ctx.measureText(s).width)
    ctx.fillText(qName, qx, qBaseline)
    qx += ctx.measureText(qName).width

    if (q.verifiedType) {
      drawVerifiedBadge(ctx, q.verifiedType, qx + 19, qBaseline - 10, 26)
      qx += 38
    } else {
      qx += 10
    }

    const qAge = formatRelativeTweetAge(q.createdAt)
    const qTail = [q.authorHandle, qAge].filter(Boolean).join(' · ')
    if (qTail && qx < qRight - 30) {
      ctx.font = `400 28px ${FONT_STACK}`
      ctx.fillStyle = COLOR_MUTED
      ctx.fillText(truncateText(qTail, qRight - qx, (s) => ctx.measureText(s).width), qx, qBaseline)
    }

    qY += quoteHeaderH
    if (quoteLines.length > 0) {
      qY += 12
      ctx.font = quoteTextFont
      ctx.fillStyle = COLOR_TEXT
      ctx.textBaseline = 'top'
      for (const line of quoteLines) {
        if (line) ctx.fillText(line, qInnerX, qY)
        qY += quoteLineH
      }
    }

    let vRect: TweetCardVideoRect | undefined
    if (includeVideoInside) {
      qY += 18
      const vx = qInnerX + Math.floor((qInnerW - drawW) / 2)
      vRect = { x: vx, y: qY, w: drawW, h: drawH, radius: 20 }
      ctx.save()
      traceRoundedRect(ctx, vx - 1, qY - 1, drawW + 2, drawH + 2, 21)
      ctx.strokeStyle = COLOR_BORDER
      ctx.lineWidth = 2
      ctx.stroke()
      ctx.restore()
    }

    return { bottomY: boxY + qBoxH, videoRect: vRect }
  }

  // 6. Position video slot + optional quote card
  let videoRect: TweetCardVideoRect
  if (meta.videoInQuote && meta.quote) {
    const res = paintQuoteBox(flowY + 22, true)
    videoRect = res.videoRect!
    flowY = res.bottomY
  } else {
    const vx = contentX + Math.floor((contentW - drawW) / 2)
    const vy = flowY + 22
    videoRect = { x: vx, y: vy, w: drawW, h: drawH, radius: videoRadius }
    // Subtle rounded border drawn 1px outside the video clip rect
    ctx.save()
    traceRoundedRect(ctx, vx - 1, vy - 1, drawW + 2, drawH + 2, videoRadius + 1)
    ctx.strokeStyle = COLOR_BORDER
    ctx.lineWidth = 2
    ctx.stroke()
    ctx.restore()
    flowY = vy + drawH

    if (meta.quote) {
      const res = paintQuoteBox(flowY + 24, false)
      flowY = res.bottomY
    }
  }

  // 7. Optional engagement stats bar
  if (hasAnyStat) {
    const barY = flowY + 28
    const iconSize = 32
    const items: Array<{ kind: 'reply' | 'retweet' | 'like' | 'bookmark' | 'share'; label: string; color: string }> = [
      { kind: 'reply', label: formatCompactCount(meta.replies), color: COLOR_MUTED },
      { kind: 'retweet', label: formatCompactCount(meta.retweets), color: COLOR_MUTED },
      { kind: 'like', label: formatCompactCount(meta.likes), color: COLOR_LIKE },
      { kind: 'bookmark', label: '', color: COLOR_MUTED },
      { kind: 'share', label: '', color: COLOR_MUTED },
    ]
    const slots = items.length
    const step = (contentW - iconSize) / (slots - 1)
    ctx.font = `500 28px ${FONT_STACK}`
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'

    for (let i = 0; i < slots; i++) {
      const it = items[i]
      const ix = Math.round(contentX + i * step)
      drawEngagementIcon(ctx, it.kind, ix, barY, iconSize, it.color)
      if (it.label) {
        ctx.fillStyle = it.color
        ctx.fillText(it.label, ix + iconSize + 10, barY + iconSize / 2 + 1)
      }
    }
  }

  // Release temporary ImageBitmaps promptly
  try { mainAvatar?.close() } catch {}
  try { quoteAvatar?.close() } catch {}

  return { outW, outH, videoRect, canvas }
}
