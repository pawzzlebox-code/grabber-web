import { NextRequest, NextResponse } from 'next/server'
import { startPhotoJob, PhotoQueueFullError } from '@/lib/photos'
import { v4 as uuid } from 'uuid'
import {
  corsHeadersFor,
  isAllowedOrigin,
  sanitizePublicError,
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
      { error: 'Download rate limit reached. Please wait a moment before trying again.' },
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
    const checkedUrl = await validatePublicUrl(body?.url)
    if (!checkedUrl.ok) {
      return NextResponse.json({ error: checkedUrl.error }, { status: 400, headers })
    }
    const id = uuid()
    if (!ipConcurrency.tryAcquire(ip, id)) {
      return NextResponse.json(
        { error: 'You already have downloads running. Please wait for one to finish.' },
        { status: 429, headers: { ...headers, 'Retry-After': '5' } },
      )
    }
    acquiredId = id
    startPhotoJob(id, checkedUrl.url)
    return NextResponse.json({ id }, { headers })
  } catch (err: any) {
    if (acquiredId) ipConcurrency.release(acquiredId)
    if (err instanceof PhotoQueueFullError) {
      return NextResponse.json({ error: err.message }, { status: 503, headers: { ...headers, 'Retry-After': '5' } })
    }
    return NextResponse.json({ error: sanitizePublicError(err) }, { status: 500, headers })
  }
}
