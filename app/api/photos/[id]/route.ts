import { NextRequest, NextResponse } from 'next/server'
import { getPhotoJob, cancelPhotoJob } from '@/lib/photos'
import { corsHeadersFor, isAllowedOrigin, isUuidV4, sanitizePublicError } from '@/lib/security'
import { cancelLimiter, clientIpFrom } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return new NextResponse(null, { status: 403 })
  }
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(origin, 'GET, DELETE, OPTIONS') })
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 })
  }
  const headers = { 'Cache-Control': 'no-store', ...corsHeadersFor(origin, 'GET, DELETE, OPTIONS') }

  const { id } = await params
  if (!isUuidV4(id)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers })
  }

  const job = getPhotoJob(id)
  if (!job) return NextResponse.json({ error: 'Not found' }, { status: 404, headers })
  return NextResponse.json({
    id: job.id,
    status: job.status,
    error: job.error ? sanitizePublicError(job.error) : undefined,
    author: job.author,
    site: job.site,
    expected: job.expected,
    files: job.files.map((f, i) => ({
      index: i,
      name: f.name,
      size: f.size,
      kind: f.kind,
      codec: f.codec,
      duration: f.duration,
      thumb: !!f.thumbPath,
      poster: !!f.posterPath,
    })),
  }, { headers })
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 })
  }
  const headers = { 'Cache-Control': 'no-store', ...corsHeadersFor(origin, 'GET, DELETE, OPTIONS') }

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

  cancelPhotoJob(id)
  return NextResponse.json({ ok: true }, { headers })
}
