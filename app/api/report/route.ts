// Zero-friction public bug report endpoint.
// Accepts optional pre-filled URL/error/device info + user note. Rate-limited
// strictly per IP so it can't be spammed, and capped to 200 reports in store.

import { NextRequest, NextResponse } from 'next/server'
import { corsHeadersFor, isAllowedOrigin } from '@/lib/security'
import { SlidingWindowLimiter, clientIpFrom } from '@/lib/rate-limit'
import { analytics } from '@/lib/analytics'

export const dynamic = 'force-dynamic'

const reportLimiter = new SlidingWindowLimiter({ maxRequests: 5, windowMs: 10 * 60 * 1000 })

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) return new NextResponse(null, { status: 403 })
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(origin, 'POST, OPTIONS') })
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 })
  }
  const headers = { 'Cache-Control': 'no-store', ...corsHeadersFor(origin, 'POST, OPTIONS') }

  const rl = reportLimiter.check(clientIpFrom(req))
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many bug reports sent recently. Please wait a few minutes.' },
      { status: 429, headers: { ...headers, 'Retry-After': String(rl.retryAfterSec) } },
    )
  }

  try {
    const body = await req.json()
    const note = typeof body?.note === 'string' ? body.note.trim() : ''
    const url = typeof body?.url === 'string' ? body.url.trim() : ''
    const errorText = typeof body?.errorText === 'string' ? body.errorText.trim() : ''
    const platform = typeof body?.platform === 'string' ? body.platform.trim() : ''
    const webCodecs = typeof body?.webCodecs === 'boolean' ? body.webCodecs : undefined

    if (!note && !errorText && !url) {
      return NextResponse.json({ error: 'Please include a short note or the link that failed.' }, { status: 400, headers })
    }

    const report = analytics.addBugReport({
      note: note || '(no note — auto-captured error)',
      url: url || undefined,
      errorText: errorText || undefined,
      platform: platform || undefined,
      webCodecs,
      userAgent: req.headers.get('user-agent') || undefined,
    })

    return NextResponse.json({ ok: true, id: report.id }, { headers })
  } catch {
    return NextResponse.json({ error: 'Invalid bug report payload.' }, { status: 400, headers })
  }
}
