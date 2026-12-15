import { NextRequest, NextResponse } from 'next/server'
import { startPhotoJob, PhotoQueueFullError } from '@/lib/photos'
import { v4 as uuid } from 'uuid'
import {
  corsHeadersFor,
  isAllowedOrigin,
  sanitizePublicError,
  validatePublicUrl,
} from '@/lib/security'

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
  const headers = { 'Cache-Control': 'no-store', ...corsHeadersFor(origin, 'POST, OPTIONS') }

  try {
    const body = await req.json()
    const checkedUrl = await validatePublicUrl(body?.url)
    if (!checkedUrl.ok) {
      return NextResponse.json({ error: checkedUrl.error }, { status: 400, headers })
    }
    const id = uuid()
    startPhotoJob(id, checkedUrl.url)
    return NextResponse.json({ id }, { headers })
  } catch (err: any) {
    if (err instanceof PhotoQueueFullError) {
      return NextResponse.json({ error: err.message }, { status: 503, headers: { ...headers, 'Retry-After': '5' } })
    }
    return NextResponse.json({ error: sanitizePublicError(err) }, { status: 500, headers })
  }
}
