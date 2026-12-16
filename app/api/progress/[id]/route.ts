import { NextRequest, NextResponse } from 'next/server'
import { getDownload } from '@/lib/downloads'
import { corsHeadersFor, isAllowedOrigin, isUuidV4, sanitizePublicError } from '@/lib/security'
import fs from 'fs'

export const dynamic = 'force-dynamic'

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return new NextResponse(null, { status: 403 })
  }
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(origin, 'GET, OPTIONS') })
}

// Polling endpoint — returns sanitized job state as plain JSON.
// Never exposes raw server command logs, internal paths, or tracebacks.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 })
  }
  const headers = { 'Cache-Control': 'no-store', ...corsHeadersFor(origin, 'GET, OPTIONS') }

  const { id } = await params
  if (!isUuidV4(id)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers })
  }

  const job = getDownload(id)
  if (!job) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers })
  }

  let fileSize: number | undefined
  if (job.status === 'done' && job.filePath) {
    try { fileSize = fs.statSync(job.filePath).size } catch {}
  }

  return NextResponse.json({
    id: job.id,
    status: job.status,
    percent: job.percent,
    speed: job.speed,
    eta: job.eta,
    totalSize: job.totalSize,
    fileName: job.fileName,
    fileSize,
    sourceCodec: job.sourceCodec,
    error: job.error ? sanitizePublicError(job.error) : undefined,
    srt: job.srt,
  }, { headers })
}
