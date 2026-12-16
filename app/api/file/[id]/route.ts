import { NextRequest, NextResponse } from 'next/server'
import { getDownload, markDownloadDelivered, TEMP_DIR } from '@/lib/downloads'
import {
  corsHeadersFor,
  isAllowedOrigin,
  isContainedRegularFile,
  isUuidV4,
  MEDIA_RESPONSE_SECURITY_HEADERS,
  sanitizeMediaDownloadFilename,
} from '@/lib/security'
import { parseByteRange } from '@/lib/cache'
import fs from 'fs'
import path from 'path'

export const dynamic = 'force-dynamic'

const FILE_ALLOWED_EXTS = new Set(['.mp4', '.webm', '.mkv', '.mov', '.m4a', '.mp3'])

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  const mimes: Record<string, string> = {
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
    '.mov': 'video/quicktime',
    '.m4a': 'audio/mp4',
    '.mp3': 'audio/mpeg',
  }
  return mimes[ext] || 'application/octet-stream'
}

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return new NextResponse(null, { status: 403 })
  }
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(origin, 'GET, OPTIONS') })
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 })
  }
  const cors = corsHeadersFor(origin, 'GET, OPTIONS')
  const errHeaders = { 'Cache-Control': 'no-store', ...cors }
  const { id } = await params
  if (!isUuidV4(id)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: errHeaders })
  }

  const job = getDownload(id)
  if (!job || job.status !== 'done' || !job.filePath) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: errHeaders })
  }

  if (!isContainedRegularFile(job.filePath, TEMP_DIR)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: errHeaders })
  }

  const stat = fs.statSync(job.filePath)
  const total = stat.size
  const parsedRange = parseByteRange(req.headers.get('range'), total)
  if (parsedRange.kind === 'invalid') {
    return NextResponse.json(
      { error: 'Range not satisfiable' },
      {
        status: 416,
        headers: { 'Content-Range': `bytes */${total}`, 'Cache-Control': 'no-store', ...cors },
      },
    )
  }

  const start = parsedRange.kind === 'range' ? parsedRange.start : 0
  const end = parsedRange.kind === 'range' ? parsedRange.end : Math.max(0, total - 1)
  const isPartial = parsedRange.kind === 'range'
  const contentLength = total === 0 ? 0 : (end - start + 1)

  const { safeName, asciiName } = sanitizeMediaDownloadFilename(
    job.fileName || 'download.mp4',
    FILE_ALLOWED_EXTS,
    '.mp4',
  )
  const inline = req.nextUrl.searchParams.get('inline') === '1'
  const mime = inline ? getMimeType(job.filePath) : 'application/octet-stream'
  const disposition = inline
    ? 'inline'
    : `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`

  const filePath = job.filePath
  const reachedTail = total === 0 || end === total - 1
  const stream = fs.createReadStream(filePath, { start, end })
  const webStream = new ReadableStream({
    start(controller) {
      stream.on('data', (chunk) => controller.enqueue(chunk))
      stream.on('end', () => {
        controller.close()
        // Delete temp file shortly after full delivery (or final byte range).
        if (reachedTail) {
          markDownloadDelivered(id)
        }
      })
      stream.on('error', (err) => controller.error(err))
    },
    cancel() {
      stream.destroy()
    },
  })

  const headers: Record<string, string> = {
    'Content-Type': mime,
    'Content-Disposition': disposition,
    'Content-Length': String(contentLength),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    ...MEDIA_RESPONSE_SECURITY_HEADERS,
    ...cors,
  }
  if (isPartial) {
    headers['Content-Range'] = `bytes ${start}-${end}/${total}`
  }

  return new Response(webStream, {
    status: isPartial ? 206 : 200,
    headers,
  })
}
