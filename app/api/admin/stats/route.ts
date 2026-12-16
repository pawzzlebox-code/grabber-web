import { NextRequest, NextResponse } from 'next/server'
import { isAdminRequest } from '@/lib/admin-auth'
import { analytics } from '@/lib/analytics'
import { activeDownloadCount, diskStats, downloadsDirBytes } from '@/lib/downloads'
import { activePhotoJobCount, photosDirBytes } from '@/lib/photos'
import { poolStats } from '@/lib/ytdlp-pool'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  if (!isAdminRequest(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: { 'Cache-Control': 'private, no-store' } })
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
      nodeVersion: process.version,
    },
  }, { headers: { 'Cache-Control': 'private, no-store' } })
}
