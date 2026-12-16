// Lightweight, zero-PII client event telemetry for /admin's Live Activity Log.
// Captures browser-only download stages (direct X CDN transfer, /api/stream
// auto-fallback, iOS WebCodecs bypass/re-encode, Save to Photos errors) so the
// owner can spot silent failures even when users don't submit a bug report.

import { NextRequest, NextResponse } from 'next/server'
import { corsHeadersFor, isAllowedOrigin } from '@/lib/security'
import { SlidingWindowLimiter, clientIpFrom } from '@/lib/rate-limit'
import { analytics, type ActivityStage } from '@/lib/analytics'

export const dynamic = 'force-dynamic'

const telemetryLimiter = new SlidingWindowLimiter({ maxRequests: 40, windowMs: 60 * 1000 })
const ALLOWED_STAGES = new Set<ActivityStage>(['direct', 'webcodecs', 'share'])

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

  const rl = telemetryLimiter.check(clientIpFrom(req))
  if (!rl.allowed) {
    return NextResponse.json({ ok: false }, { status: 429, headers })
  }

  try {
    const body = await req.json()
    const stage = body?.stage as ActivityStage
    if (!ALLOWED_STAGES.has(stage)) {
      return NextResponse.json({ error: 'Invalid stage.' }, { status: 400, headers })
    }
    const ok = Boolean(body?.ok)
    const rawUrl = typeof body?.url === 'string' ? body.url.trim() : ''
    let cleanUrl: string | undefined
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          cleanUrl = parsed.toString()
        }
      } catch {}
    }
    const detail = typeof body?.detail === 'string' ? body.detail.trim().slice(0, 240) : undefined
    const ms = typeof body?.ms === 'number' && Number.isFinite(body.ms) && body.ms >= 0 && body.ms < 600_000
      ? Math.round(body.ms)
      : undefined
    const device = typeof body?.device === 'string' ? body.device.trim().slice(0, 48) : undefined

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
