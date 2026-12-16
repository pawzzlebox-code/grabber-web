import { NextRequest, NextResponse } from 'next/server'
import {
  enrichCachedTwitterInfo,
  fetchVideoInfo,
  getCachedVideoInfo,
  PhotoFallbackSignal,
  QueueFullError,
} from '@/lib/downloads'
import {
  corsHeadersFor,
  isAllowedOrigin,
  sanitizePublicError,
  validateOptionalReferer,
  validatePublicUrl,
} from '@/lib/security'
import { clientIpFrom, infoLimiter } from '@/lib/rate-limit'
import { checkTurnstileRequest, hasTurnstileCredential } from '@/lib/turnstile'
import { analytics } from '@/lib/analytics'

export const dynamic = 'force-dynamic'

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return new NextResponse(null, { status: 403 })
  }
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(origin, 'GET, OPTIONS') })
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 })
  }
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    ...corsHeadersFor(origin, 'GET, OPTIONS'),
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

  const rl = infoLimiter.check(ip)
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many lookups. Please wait a few seconds and try again.' },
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

  const rawUrl = req.nextUrl.searchParams.get('url')
  const rawReferer = req.nextUrl.searchParams.get('referer')

  // Syntactic SSRF/scheme validation first (<0.05ms) so infoCache hits skip DNS RTT.
  const syntaxUrl = await validatePublicUrl(rawUrl, { resolveDns: false })
  if (!syntaxUrl.ok) {
    return NextResponse.json({ error: syntaxUrl.error }, { status: 400, headers })
  }
  const syntaxRef = await validateOptionalReferer(rawReferer, { resolveDns: false })
  if (!syntaxRef.ok) {
    return NextResponse.json({ error: syntaxRef.error }, { status: 400, headers })
  }

  const startedAt = Date.now()
  const wantEnrich = req.nextUrl.searchParams.get('enrich') === '1'
  const cached = getCachedVideoInfo(syntaxUrl.url)
  if (cached) {
    if (wantEnrich) {
      const enriched = await enrichCachedTwitterInfo(syntaxUrl.url)
      return NextResponse.json(
        { videos: enriched || cached },
        { headers: { ...headers, 'x-cache': 'ENRICH' } },
      )
    }
    const topLabel = cached[0]?.formats[0]?.label || 'video'
    analytics.recordEvent('info', {
      url: syntaxUrl.url,
      stage: 'info',
      detail: `HIT · ${topLabel}${cached.length > 1 ? ` (${cached.length} vids)` : ''}`,
      ms: Date.now() - startedAt,
    })
    if (cached.some((v) => v.formats.some((f) => !!f.directUrl))) {
      analytics.recordEvent('direct', { url: syntaxUrl.url, skipActivity: true })
    }
    return NextResponse.json({ videos: cached }, { headers: { ...headers, 'x-cache': 'HIT' } })
  }

  const checkedUrl = await validatePublicUrl(syntaxUrl.url)
  if (!checkedUrl.ok) {
    return NextResponse.json({ error: checkedUrl.error }, { status: 400, headers })
  }

  const checkedReferer = await validateOptionalReferer(syntaxRef.referer)
  if (!checkedReferer.ok) {
    return NextResponse.json({ error: checkedReferer.error }, { status: 400, headers })
  }

  try {
    const videos = await fetchVideoInfo(checkedUrl.url, 0, checkedReferer.referer)
    const topLabel = videos[0]?.formats[0]?.label || 'video'
    analytics.recordEvent('info', {
      url: checkedUrl.url,
      stage: 'info',
      detail: `MISS · ${topLabel}${videos.length > 1 ? ` (${videos.length} vids)` : ''}`,
      ms: Date.now() - startedAt,
    })
    if (videos.some((v) => v.formats.some((f) => !!f.directUrl))) {
      analytics.recordEvent('direct', { url: checkedUrl.url, skipActivity: true })
    }
    return NextResponse.json({ videos }, { headers: { ...headers, 'x-cache': 'MISS' } })
  } catch (err: any) {
    if (err instanceof PhotoFallbackSignal) {
      analytics.recordEvent('info', {
        url: checkedUrl.url,
        stage: 'info',
        detail: 'Photo post → switched to photo engine',
        ms: Date.now() - startedAt,
      })
      return NextResponse.json({ videos: [], photoFallback: true }, { status: 200, headers })
    }
    if (err instanceof QueueFullError) {
      return NextResponse.json({ error: err.message }, { status: 503, headers: { ...headers, 'Retry-After': '5' } })
    }
    const cleanErr = sanitizePublicError(err)
    analytics.recordEvent('error', {
      url: checkedUrl.url,
      stage: 'info',
      errorReason: cleanErr,
      ms: Date.now() - startedAt,
    })
    return NextResponse.json({ error: cleanErr }, { status: 500, headers })
  }
}
