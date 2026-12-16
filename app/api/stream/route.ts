// Disk-free, HMAC-authenticated streaming proxy for X / Twitter progressive MP4s
// whose CDN blocks browser CORS or gets throttled over ISP IPv4 DPI.
// Streams bytes straight from upstream to the client without touching server disk;
// `fetchValidatedMediaStream` pins verified DNS IPs at socket-connect time, blocks
// active MIME types (image/svg+xml, html, xml), and caps total streamed bytes.

import { NextRequest, NextResponse } from 'next/server'
import {
  corsHeadersFor,
  isAllowedOrigin,
  MEDIA_RESPONSE_SECURITY_HEADERS,
  sanitizeMediaDownloadFilename,
  sanitizePublicError,
  validatePublicUrl,
} from '@/lib/security'
import { fetchValidatedMediaStream, StreamProxyError } from '@/lib/stream-proxy'
import { clientIpFrom, streamLimiter } from '@/lib/rate-limit'
import { verifyStreamToken } from '@/lib/turnstile'
import { isTrustedTwitterCdnUrl } from '@/lib/twitter-fast'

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
  // performs full DNS + private-IP SSRF validation and socket-level IP pinning.
  const syntaxUrl = await validatePublicUrl(rawUrl, { resolveDns: false })
  if (!syntaxUrl.ok) {
    return NextResponse.json({ error: syntaxUrl.error }, { status: 400, headers: cors })
  }

  if (!isTrustedTwitterCdnUrl(syntaxUrl.url)) {
    return NextResponse.json(
      { error: 'Untrusted stream host.' },
      { status: 403, headers: cors },
    )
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

  const { safeName, asciiName } = sanitizeMediaDownloadFilename(req.nextUrl.searchParams.get('filename'))
  const inline = req.nextUrl.searchParams.get('inline') === '1'

  try {
    const { response } = await fetchValidatedMediaStream({
      url: syntaxUrl.url,
      range: req.headers.get('range'),
      signal: req.signal,
    })

    const outHeaders: Record<string, string> = {
      'Content-Type': response.headers.get('content-type') || 'application/octet-stream',
      'Content-Disposition': inline
        ? 'inline'
        : `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
      'Cache-Control': 'no-store',
      ...MEDIA_RESPONSE_SECURITY_HEADERS,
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
