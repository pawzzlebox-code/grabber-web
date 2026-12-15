// Loopback-only internal health endpoint used by scripts/update-extractors.sh
// and local monitoring to check whether any jobs are currently in flight.
// Never returns URLs, tracebacks, proxy config, or user data.

import { NextRequest, NextResponse } from 'next/server'
import { activeDownloadCount, diskStats } from '@/lib/downloads'
import { activePhotoJobCount } from '@/lib/photos'
import { isInternalHealthAuthorized } from '@/lib/security'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  if (!isInternalHealthAuthorized(req)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: { 'Cache-Control': 'no-store' } })
  }

  const disk = diskStats()
  return NextResponse.json({
    ok: true,
    activeVideoJobs: activeDownloadCount(),
    activePhotoJobs: activePhotoJobCount(),
    diskFreeBytes: disk?.freeBytes ?? null,
    diskTotalBytes: disk?.totalBytes ?? null,
  }, {
    headers: { 'Cache-Control': 'no-store' },
  })
}
