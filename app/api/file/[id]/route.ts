import { NextRequest, NextResponse } from 'next/server'
import { getDownload, forgetJob } from '@/lib/downloads'
import { corsHeadersFor, isAllowedOrigin } from '@/lib/security'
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
  const fileName = job.fileName || 'download.mp4'
  const asciiName = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_')
  const inline = req.nextUrl.searchParams.get('inline') === '1'
  const mime = inline ? getMimeType(job.filePath) : 'application/octet-stream'
  const disposition = inline
    ? 'inline'
    : `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`

  const filePath = job.filePath
  const jobId = params.id
  const stream = fs.createReadStream(filePath)
  const webStream = new ReadableStream({
    start(controller) {
      stream.on('data', (chunk) => controller.enqueue(chunk))
      stream.on('end', () => {
        controller.close()
        setTimeout(() => forgetJob(jobId), 5 * 60 * 1000)
      })
      stream.on('error', (err) => controller.error(err))
    },
    cancel() {
      stream.destroy()
    },
  })

  return new Response(webStream, {
    headers: {
      'Content-Type': mime,
      'Content-Disposition': disposition,
      'Content-Length': String(stat.size),
      'Cache-Control': 'no-store',
      ...cors,
    },
  })
}
