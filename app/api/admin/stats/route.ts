import { NextRequest, NextResponse } from 'next/server'
import { authorizeAdminRequest, isAdminConfigured } from '@/lib/admin-auth'
import { analytics } from '@/lib/analytics'
import { activeDownloadCount, diskStats, downloadsDirBytes } from '@/lib/downloads'
import { activePhotoJobCount, photosDirBytes } from '@/lib/photos'
import { poolStats } from '@/lib/ytdlp-pool'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'private, no-store' }

export async function GET(req: NextRequest) {
  if (!isAdminConfigured()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })
  }
  const { cfAccessOk, adminOk } = await authorizeAdminRequest(req)
  if (!cfAccessOk) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  }
  if (!adminOk) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE })
  }

  const disk = diskStats()
  const mem = process.memoryUsage()

  return NextResponse.json({
    analytics: analytics.summary(),
    reports: analytics.listBugReports(),
    activity: analytics.listActivity(),
    system: {
      activeVideoJobs: activeDownloadCount(),
      activePhotoJobs: activePhotoJobCount(),
      pools: poolStats(),
      tempBytes: downloadsDirBytes() + photosDirBytes(),
      diskFreeBytes: disk?.freeBytes ?? null,
      diskTotalBytes: disk?.totalBytes ?? null,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      uptimeSec: Math.round(process.uptime()),
    },
  }, { headers: NO_STORE })
}
