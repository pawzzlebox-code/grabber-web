import { NextRequest, NextResponse } from 'next/server'
import { getDownload, markDownloadDelivered } from '@/lib/downloads'
import { corsHeadersFor, isAllowedOrigin } from '@/lib/security'
import { parseByteRange } from '@/lib/cache'
import fs from 'fs'
import path from 'path'

export const dynamic = 'force-dynamic'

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

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return new Response('Origin not allowed', { status: 403 })
  }
  const cors = corsHeadersFor(origin, 'GET, OPTIONS')

  const job = getDownload(params.id)
  if (!job || job.status !== 'done' || !job.filePath) {
    return new Response('Not found', { status: 404, headers: cors })
  }

  if (!fs.existsSync(job.filePath)) {
    return new Response('File not found', { status: 404, headers: cors })
  }

  const stat = fs.statSync(job.filePath)
  const total = stat.size
  const parsedRange = parseByteRange(req.headers.get('range'), total)
  if (parsedRange.kind === 'invalid') {
    return new Response('Range not satisfiable', {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}`, 'Cache-Control': 'no-store', ...cors },
    })
  }

  const start = parsedRange.kind === 'range' ? parsedRange.start : 0
  const end = parsedRange.kind === 'range' ? parsedRange.end : Math.max(0, total - 1)
  const isPartial = parsedRange.kind === 'range'
  const contentLength = total === 0 ? 0 : (end - start + 1)

  const fileName = job.fileName || 'download.mp4'
  const asciiName = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_')
  const inline = req.nextUrl.searchParams.get('inline') === '1'
  const mime = inline ? getMimeType(job.filePath) : 'application/octet-stream'
  const disposition = inline
    ? 'inline'
    : `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`

  const filePath = job.filePath
  const jobId = params.id
  const reachedTail = total === 0 || end === total - 1
  const stream = fs.createReadStream(filePath, { start, end })
  const webStream = new ReadableStream({
    start(controller) {
      stream.on('data', (chunk) => controller.enqueue(chunk))
      stream.on('end', () => {
        controller.close()
        // Delete temp file shortly after full delivery (or final byte range).
        if (reachedTail) {
          markDownloadDelivered(jobId)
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
