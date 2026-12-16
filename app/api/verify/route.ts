// Exchanges a Cloudflare Turnstile token for a short-lived HMAC-signed
// HttpOnly session cookie so real users aren't re-challenged on every click.

import { NextRequest, NextResponse } from 'next/server'
import { corsHeadersFor, isAllowedOrigin } from '@/lib/security'
import { clientIpFrom, infoLimiter } from '@/lib/rate-limit'
import { buildSessionSetCookie, isTurnstileEnabled, verifyTurnstileToken } from '@/lib/turnstile'

export const dynamic = 'force-dynamic'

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
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    ...corsHeadersFor(origin, 'POST, OPTIONS'),
  }

  const ip = clientIpFrom(req)
  const rl = infoLimiter.check(`verify:${ip}`)
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many verification attempts. Please wait a moment.' },
      { status: 429, headers: { ...headers, 'Retry-After': String(rl.retryAfterSec) } },
    )
  }

  if (!isTurnstileEnabled()) {
    return NextResponse.json({ ok: true, enabled: false }, { headers })
  }

  let token = ''
  try {
    const body = await req.json()
    token = typeof body?.token === 'string' ? body.token : ''
  } catch {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400, headers })
  }

  const verified = await verifyTurnstileToken(token, ip)
  if (!verified.ok) {
    return NextResponse.json({ error: verified.error || 'Verification failed.' }, { status: 403, headers })
  }

  headers['Set-Cookie'] = buildSessionSetCookie(ip)
  headers['x-grabber-verified'] = '1'
  return NextResponse.json({ ok: true, enabled: true }, { headers })
}
