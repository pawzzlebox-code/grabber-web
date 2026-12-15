import { NextRequest, NextResponse } from 'next/server'
import { fetchVideoInfo } from '@/lib/downloads'
import {
  corsHeadersFor,
  isAllowedOrigin,
  sanitizePublicError,
  validateOptionalReferer,
  validatePublicUrl,
} from '@/lib/security'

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
  const headers = { 'Cache-Control': 'no-store', ...corsHeadersFor(origin, 'GET, OPTIONS') }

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
    return NextResponse.json({ videos }, { headers })
  } catch (err: any) {
    return NextResponse.json({ error: sanitizePublicError(err) }, { status: 500, headers })
  }
}
