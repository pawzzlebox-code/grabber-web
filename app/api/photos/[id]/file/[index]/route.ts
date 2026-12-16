import { NextRequest, NextResponse } from 'next/server'
import { ALLOWED_PHOTO_JOB_EXTS, getPhotoJob, markPhotoFileServed, PHOTOS_DIR } from '@/lib/photos'
import {
  corsHeadersFor,
  isAllowedOrigin,
  isContainedRegularFile,
  isUuidV4,
  MEDIA_RESPONSE_SECURITY_HEADERS,
  sanitizeMediaDownloadFilename,
} from '@/lib/security'
import fs from 'fs'
import path from 'path'

export const dynamic = 'force-dynamic'

function mime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  const m: Record<string, string> = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
    '.avif': 'image/avif', '.heic': 'image/heic', '.heif': 'image/heif', '.bmp': 'image/bmp',
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
    '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  }
  return m[ext] || 'application/octet-stream'
}

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return new NextResponse(null, { status: 403 })
  }
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(origin, 'GET, OPTIONS') })
}

// ?v=thumb — the 32px square preview; ?v=poster — a video's frame (both JPEG,
// made in lib/photos.ts prepareFile). No ?v — the file itself.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; index: string }> },
) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 })
  }
  const cors = corsHeadersFor(origin, 'GET, OPTIONS')
  const errHeaders = { 'Cache-Control': 'no-store', ...cors }

  const { id, index } = await params
  if (!isUuidV4(id) || !/^\d{1,3}$/.test(index)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: errHeaders })
  }

  const job = getPhotoJob(id)
  if (!job) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: errHeaders })
  const idx = parseInt(index, 10)
  const file = job.files[idx]
  if (!file) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: errHeaders })
  const variant = req.nextUrl.searchParams.get('v')
  const filePath = variant === 'thumb' ? file.thumbPath
    : variant === 'poster' ? file.posterPath
    : file.fullPath

  const jobDir = path.join(PHOTOS_DIR, id)
  if (
    !filePath ||
    !ALLOWED_PHOTO_JOB_EXTS.has(path.extname(filePath).toLowerCase()) ||
    !isContainedRegularFile(filePath, jobDir)
  ) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: errHeaders })
  }

  const stat = fs.statSync(filePath)
  const stream = fs.createReadStream(filePath)
  const isFullFile = !variant
  const { safeName, asciiName } = sanitizeMediaDownloadFilename(
    isFullFile ? (file.name || path.basename(filePath)) : 'preview.jpg',
    ALLOWED_PHOTO_JOB_EXTS,
    '.jpg',
  )
  const webStream = new ReadableStream({
    start(controller) {
      stream.on('data', (chunk) => controller.enqueue(chunk))
      stream.on('end', () => {
        controller.close()
        if (isFullFile) markPhotoFileServed(id, idx)
      })
      stream.on('error', (err) => controller.error(err))
    },
    cancel() { stream.destroy() },
  })

  return new Response(webStream, {
    headers: {
      'Content-Type': mime(filePath),
      'Content-Disposition': `inline; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
      'Content-Length': String(stat.size),
      'Cache-Control': 'no-store',
      ...MEDIA_RESPONSE_SECURITY_HEADERS,
      ...cors,
    },
  })
}
