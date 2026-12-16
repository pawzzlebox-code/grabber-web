import { NextRequest, NextResponse } from 'next/server'
import { startDownload, QueueFullError, ServerBusyError } from '@/lib/downloads'
import { v4 as uuid } from 'uuid'
import {
  corsHeadersFor,
  isAllowedOrigin,
  sanitizePublicError,
  validateFormatId,
  validateOptionalReferer,
  validatePublicUrl,
} from '@/lib/security'
import { clientIpFrom, downloadLimiter, ipConcurrency } from '@/lib/rate-limit'
import { checkTurnstileRequest, hasTurnstileCredential } from '@/lib/turnstile'
import { analytics } from '@/lib/analytics'

export const dynamic = 'force-dynamic'

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return new NextResponse(null, { status: 403 })
  }
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(origin, 'POST, OPTIONS') })
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 })
  }
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    ...corsHeadersFor(origin, 'POST, OPTIONS'),
  }

  const maint = analytics.getMaintenance()
  if (maint.enabled) {
    return NextResponse.json({ error: maint.message }, { status: 503, headers })
  }

  const ip = clientIpFrom(req)
  if (!hasTurnstileCredential(req, ip)) {
    return NextResponse.json(
      { error: 'Human verification required. Please refresh the page.' },
      { status: 403, headers },
    )
  }

  const rl = downloadLimiter.check(ip)
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Download rate limit reached. Please wait a moment before starting another.' },
      { status: 429, headers: { ...headers, 'Retry-After': String(rl.retryAfterSec) } },
    )
  }

  const ts = await checkTurnstileRequest(req, ip)
  if (!ts.ok) {
    return NextResponse.json({ error: ts.error || 'Verification required.' }, { status: 403, headers })
  }
  if (ts.setCookie) {
    headers['Set-Cookie'] = ts.setCookie
    headers['x-grabber-verified'] = '1'
  }

  let acquiredId: string | null = null
  try {
    const body = await req.json()
    const {
      url,
      formatId,
      title,
      thumbnail,
      playlistIndex,
      verticalPad,
      duration,
      instantMode,
      referer,
    } = body || {}

    const checkedUrl = await validatePublicUrl(url)
    if (!checkedUrl.ok) {
      return NextResponse.json({ error: checkedUrl.error }, { status: 400, headers })
    }

    const checkedFmt = validateFormatId(formatId)
    if (!checkedFmt.ok) {
      return NextResponse.json({ error: checkedFmt.error }, { status: 400, headers })
    }

    const checkedRef = await validateOptionalReferer(referer)
    if (!checkedRef.ok) {
      return NextResponse.json({ error: checkedRef.error }, { status: 400, headers })
    }

    const safePlaylistIndex =
      typeof playlistIndex === 'number' && Number.isInteger(playlistIndex) && playlistIndex >= 1 && playlistIndex <= 50
        ? playlistIndex
        : undefined
    const safeDuration =
      typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? duration : 0
    const safeTitle = typeof title === 'string' ? title.slice(0, 200) : undefined
    const safeThumb = typeof thumbnail === 'string' && /^https?:\/\//i.test(thumbnail) ? thumbnail.slice(0, 1024) : ''

    const id = uuid()
    if (!ipConcurrency.tryAcquire(ip, id)) {
      return NextResponse.json(
        { error: 'You already have downloads running. Please wait for one to finish.' },
        { status: 429, headers: { ...headers, 'Retry-After': '5' } },
      )
    }
    acquiredId = id

    startDownload(
      id,
      checkedUrl.url,
      checkedFmt.formatId,
      safeTitle,
      safeThumb,
      safePlaylistIndex,
      Boolean(verticalPad),
      safeDuration,
      false, // server-side Groq subtitles disabled in public mode
      Boolean(instantMode),
      checkedRef.referer,
    )

    return NextResponse.json({ id }, { headers })
  } catch (err: any) {
    if (acquiredId) ipConcurrency.release(acquiredId)
    if (err instanceof QueueFullError || err instanceof ServerBusyError) {
      return NextResponse.json({ error: err.message }, { status: 503, headers: { ...headers, 'Retry-After': '5' } })
    }
    return NextResponse.json({ error: sanitizePublicError(err) }, { status: 500, headers })
  }
}
