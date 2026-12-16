import { NextRequest, NextResponse } from 'next/server'
import { cancelDownload } from '@/lib/downloads'
import { corsHeadersFor, isAllowedOrigin, isUuidV4, sanitizePublicError } from '@/lib/security'
import { cancelLimiter, clientIpFrom } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return new NextResponse(null, { status: 403 })
  }
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(origin, 'POST, OPTIONS') })
}

// Cancel an in-flight download (rate-limited per IP to prevent worker-kill spam — BUG-09).
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 })
  }
  const headers = { 'Cache-Control': 'no-store', ...corsHeadersFor(origin, 'POST, OPTIONS') }

  const rl = cancelLimiter.check(clientIpFrom(req))
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many cancel requests. Please wait a moment.' },
      { status: 429, headers: { ...headers, 'Retry-After': String(rl.retryAfterSec) } },
    )
  }

  const { id } = await params
  if (!isUuidV4(id)) {
    return NextResponse.json({ error: 'Invalid job ID.' }, { status: 400, headers })
  }

  try {
    cancelDownload(id)
    return NextResponse.json({ ok: true }, { headers })
  } catch (err: any) {
    return NextResponse.json({ error: sanitizePublicError(err) }, { status: 500, headers })
  }
}
