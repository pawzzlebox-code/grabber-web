// Disk-free, HMAC-authenticated streaming proxy for progressive media URLs
// whose CDN blocks browser CORS or gets throttled over ISP IPv4 DPI.
// Streams bytes straight from upstream to the client without touching server
// disk; `fetchValidatedMediaStream` validates hop 0 and every redirect hop against SSRF.

import { NextRequest, NextResponse } from 'next/server'
import {
  corsHeadersFor,
  isAllowedOrigin,
  sanitizePublicError,
  validateOptionalReferer,
  validatePublicUrl,
} from '@/lib/security'
import { fetchValidatedMediaStream, StreamProxyError } from '@/lib/stream-proxy'
import { clientIpFrom, streamLimiter } from '@/lib/rate-limit'
import { verifyStreamToken } from '@/lib/turnstile'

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
  const cors = corsHeadersFor(origin, 'GET, OPTIONS')

  const rawUrl = req.nextUrl.searchParams.get('url')
  const streamToken = req.nextUrl.searchParams.get('token')

  // Syntactic URL check only here (0 DNS calls) — `fetchValidatedMediaStream`
  // performs full DNS + private-IP SSRF validation on hop 0 and every redirect hop.
  const syntaxUrl = await validatePublicUrl(rawUrl, { resolveDns: false })
  if (!syntaxUrl.ok) {
    return NextResponse.json({ error: syntaxUrl.error }, { status: 400, headers: cors })
  }

  if (
    !verifyStreamToken(streamToken, rawUrl) &&
    !verifyStreamToken(streamToken, syntaxUrl.url)
  ) {
    return NextResponse.json(
      { error: 'Invalid or expired stream token.' },
      { status: 403, headers: cors },
    )
  }

  const rl = streamLimiter.check(clientIpFrom(req))
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many stream requests. Please wait a moment.' },
      { status: 429, headers: { ...cors, 'Retry-After': String(rl.retryAfterSec) } },
    )
  }

  const checkedRef = await validateOptionalReferer(req.nextUrl.searchParams.get('referer'))
  if (!checkedRef.ok) {
    return NextResponse.json({ error: checkedRef.error }, { status: 400, headers: cors })
  }

  const rawName = (req.nextUrl.searchParams.get('filename') || 'video.mp4').slice(0, 180)
  const asciiName = rawName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_')
  const inline = req.nextUrl.searchParams.get('inline') === '1'

  try {
    const { response } = await fetchValidatedMediaStream({
      url: syntaxUrl.url,
      referer: checkedRef.referer,
      range: req.headers.get('range'),
      signal: req.signal,
    })

    const outHeaders: Record<string, string> = {
      'Content-Type': response.headers.get('content-type') || 'application/octet-stream',
      'Content-Disposition': inline
        ? 'inline'
        : `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(rawName)}`,
      'Cache-Control': 'no-store',
      ...cors,
    }
    for (const h of ['content-length', 'content-range', 'accept-ranges']) {
      const v = response.headers.get(h)
      if (v) outHeaders[h] = v
    }

    return new Response(response.body, {
      status: response.status,
      headers: outHeaders,
    })
  } catch (err: any) {
    if (err instanceof StreamProxyError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode, headers: cors })
    }
    return NextResponse.json({ error: sanitizePublicError(err) }, { status: 502, headers: cors })
  }
}
