import { NextRequest, NextResponse } from 'next/server'
import { fetchVideoInfo, QueueFullError } from '@/lib/downloads'
import {
  corsHeadersFor,
  isAllowedOrigin,
  sanitizePublicError,
  validateOptionalReferer,
  validatePublicUrl,
} from '@/lib/security'
import { clientIpFrom, infoLimiter } from '@/lib/rate-limit'
import { checkTurnstileRequest } from '@/lib/turnstile'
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
  if (ts.setCookie) headers['Set-Cookie'] = ts.setCookie

  const rawUrl = req.nextUrl.searchParams.get('url')
  const checkedUrl = await validatePublicUrl(rawUrl)
  if (!checkedUrl.ok) {
    return NextResponse.json({ error: checkedUrl.error }, { status: 400, headers })
  }

  const checkedReferer = await validateOptionalReferer(req.nextUrl.searchParams.get('referer'))
  if (!checkedReferer.ok) {
    return NextResponse.json({ error: checkedReferer.error }, { status: 400, headers })
  }

  try {
    const videos = await fetchVideoInfo(checkedUrl.url, 0, checkedReferer.referer)
    analytics.recordEvent('info', { url: checkedUrl.url })
    return NextResponse.json({ videos }, { headers })
  } catch (err: any) {
    if (err instanceof QueueFullError) {
      return NextResponse.json({ error: err.message }, { status: 503, headers: { ...headers, 'Retry-After': '5' } })
    }
    const cleanErr = sanitizePublicError(err)
    analytics.recordEvent('error', { url: checkedUrl.url, errorReason: cleanErr })
    return NextResponse.json({ error: cleanErr }, { status: 500, headers })
  }
}
