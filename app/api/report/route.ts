// Public bug report & feature suggestion endpoint (Turnstile-verified & moderated).
// Enforces Turnstile session verification, per-IP (/64 IPv6) rate limiting, and
// strict anti-abuse moderation across ALL user-controlled fields (`note`,
// `errorText`, `platform`, and decoded `url`) so toxic text never reaches `/admin`.

import { NextRequest, NextResponse } from 'next/server'
import { corsHeadersFor, isAllowedOrigin, stripControlChars } from '@/lib/security'
import { SlidingWindowLimiter, clientIpFrom } from '@/lib/rate-limit'
import { analytics } from '@/lib/analytics'
import { checkFeedbackRespectful } from '@/lib/moderation'
import { checkTurnstileRequest, hasTurnstileCredential } from '@/lib/turnstile'

export const dynamic = 'force-dynamic'

const reportLimiter = new SlidingWindowLimiter({ maxRequests: 5, windowMs: 10 * 60 * 1000 })

const ALLOWED_CATEGORIES = new Set([
  'Link failed to fetch',
  'Download stuck / failed',
  "Won't save to Photos",
  'Audio / quality issue',
  'Photo / carousel issue',
  'Slow / rate limited',
  'Other bug',
  'New site support',
  'iPhone / Shortcut',
  'Quality / format',
  'UI / workflow',
  'Other idea',
])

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
    return NextResponse.json(
      { error: 'Human verification required. Please refresh the page.' },
      { status: 403, headers },
    )
  }

  const rl = reportLimiter.check(ip)
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many submissions recently. Please wait a few minutes.' },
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

  try {
    const body = await req.json()
    const kind: 'bug' | 'feature' = body?.kind === 'feature' ? 'feature' : 'bug'
    const rawCategory = typeof body?.category === 'string' ? stripControlChars(body.category).trim() : ''
    const category = ALLOWED_CATEGORIES.has(rawCategory) ? rawCategory : undefined
    const note = typeof body?.note === 'string' ? stripControlChars(body.note, true).trim() : ''
    const url = typeof body?.url === 'string' ? stripControlChars(body.url).trim() : ''
    const errorText = typeof body?.errorText === 'string' ? stripControlChars(body.errorText).trim() : ''
    const platform = typeof body?.platform === 'string' ? stripControlChars(body.platform).trim() : ''
    const webCodecs = typeof body?.webCodecs === 'boolean' ? body.webCodecs : undefined

    if (!note && !errorText && !url && !category) {
      return NextResponse.json(
        { error: kind === 'feature' ? 'Tell us what feature you would like to see.' : 'Pick an issue or add a quick note.' },
        { status: 400, headers },
      )
    }

    // Validate URL field if provided so it cannot be abused as an unfiltered text box
    let cleanUrl: string | undefined
    if (url) {
      try {
        const parsed = new URL(url)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return NextResponse.json({ error: 'Link must start with http:// or https://.' }, { status: 400, headers })
        }
        cleanUrl = parsed.toString()
      } catch {
        return NextResponse.json({ error: 'Please enter a valid http(s) link or leave it blank.' }, { status: 400, headers })
      }
    }

    // Strict anti-hate / anti-abuse moderation across ALL client-supplied text fields (HIGH-05)
    for (const field of [note, errorText, platform, cleanUrl ? safelyDecodeUrl(cleanUrl) : '']) {
      if (!field) continue
      const modCheck = checkFeedbackRespectful(field)
      if (!modCheck.ok) {
        return NextResponse.json(
          { error: modCheck.reason || 'Please keep feedback constructive and respectful.' },
          { status: 400, headers },
        )
      }
    }

    const report = analytics.addBugReport({
      kind,
      category,
      note: note || (category ? `[${category}]` : '(auto-captured error)'),
      url: cleanUrl,
      errorText: errorText || undefined,
      platform: platform || undefined,
      webCodecs,
      userAgent: stripControlChars(req.headers.get('user-agent') || '').trim() || undefined,
    })

    return NextResponse.json({ ok: true, id: report.id }, { headers })
  } catch {
    return NextResponse.json({ error: 'Invalid feedback payload.' }, { status: 400, headers })
  }
}
