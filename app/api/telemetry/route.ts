// Authenticated, moderated zero-PII client event telemetry for /admin's Live Activity Log.
// Requires a valid Turnstile session (`grabber_verified` cookie or inline token) and
// runs anti-abuse moderation across every client-supplied field so unauthenticated
// scripts cannot wipe out or inject abusive strings into `/admin` (HIGH-05).

import { NextRequest, NextResponse } from 'next/server'
import { corsHeadersFor, isAllowedOrigin, stripControlChars } from '@/lib/security'
import { SlidingWindowLimiter, clientIpFrom } from '@/lib/rate-limit'
import { analytics, type ActivityStage } from '@/lib/analytics'
import { checkTurnstileRequest, hasTurnstileCredential } from '@/lib/turnstile'
import { checkFeedbackRespectful } from '@/lib/moderation'

export const dynamic = 'force-dynamic'

const telemetryLimiter = new SlidingWindowLimiter({ maxRequests: 20, windowMs: 60 * 1000 })
const ALLOWED_STAGES = new Set<ActivityStage>(['direct', 'webcodecs', 'share'])

function safelyDecodeUrl(u: string): string {
  try {
    return decodeURIComponent(u)
  } catch {
    return u
  }
}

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
  if (!hasTurnstileCredential(req, ip)) {
    return NextResponse.json({ ok: false }, { status: 403, headers })
  }

  const rl = telemetryLimiter.check(ip)
  if (!rl.allowed) {
    return NextResponse.json({ ok: false }, { status: 429, headers })
  }

  const ts = await checkTurnstileRequest(req, ip)
  if (!ts.ok) {
    return NextResponse.json({ ok: false }, { status: 403, headers })
  }
  if (ts.setCookie) {
    headers['Set-Cookie'] = ts.setCookie
    headers['x-grabber-verified'] = '1'
  }

  try {
    const body = await req.json()
    const stage = body?.stage as ActivityStage
    if (!ALLOWED_STAGES.has(stage)) {
      return NextResponse.json({ error: 'Invalid stage.' }, { status: 400, headers })
    }
    const ok = Boolean(body?.ok)
    const rawUrl = typeof body?.url === 'string' ? stripControlChars(body.url).trim() : ''
    let cleanUrl: string | undefined
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          cleanUrl = parsed.toString().slice(0, 400)
        }
      } catch {}
    }

    const detail = typeof body?.detail === 'string'
      ? stripControlChars(body.detail).trim().slice(0, 240)
      : undefined
    const ms = typeof body?.ms === 'number' && Number.isFinite(body.ms) && body.ms >= 0 && body.ms < 600_000
      ? Math.round(body.ms)
      : undefined
    const device = typeof body?.device === 'string'
      ? stripControlChars(body.device).trim().slice(0, 48)
      : undefined

    for (const candidate of [detail, device, cleanUrl ? safelyDecodeUrl(cleanUrl) : undefined]) {
      if (candidate && !checkFeedbackRespectful(candidate).ok) {
        return NextResponse.json({ ok: false }, { status: 400, headers })
      }
    }

    analytics.recordActivity({
      kind: ok ? 'direct' : 'error',
      stage,
      ok,
      url: cleanUrl,
      detail,
      ms,
      device,
    })

    return NextResponse.json({ ok: true }, { headers })
  } catch {
    return NextResponse.json({ error: 'Invalid payload.' }, { status: 400, headers })
  }
}
