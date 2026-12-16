// Public lightweight live system status endpoint.
// Exposes high-level operational health (never internal paths, IPs, secrets, or
// raw traffic counts) so the top-left console indicator reflects real status.

import { NextResponse } from 'next/server'
import { analytics, type PlatformKey } from '@/lib/analytics'
import { activeDownloadCount, diskStats } from '@/lib/downloads'
import { activePhotoJobCount } from '@/lib/photos'
import { poolStats, warmInfoPool } from '@/lib/ytdlp-pool'

export const dynamic = 'force-dynamic'

export type ServiceHealth = 'operational' | 'busy' | 'degraded' | 'maintenance'
export type OverallHealth = 'online' | 'busy' | 'degraded' | 'maintenance'

function platformHealth(
  site: PlatformKey,
  bySite: Record<PlatformKey, { ok: number; err: number }>,
  maintenance: boolean,
): ServiceHealth {
  if (maintenance) return 'maintenance'
  const stats = bySite[site]
  if (!stats) return 'operational'
  const total = stats.ok + stats.err
  // Only flag degraded once there is enough sample volume to avoid single bad links tripping it
  if (total >= 4 && stats.err / total >= 0.55) return 'degraded'
  return 'operational'
}

export async function GET() {
  // Pre-warm Python info workers in the background so the first non-X link never
  // pays the ~700ms cold Python import penalty.
  try { warmInfoPool() } catch {}
  const summary = analytics.summary()
  const maint = summary.maintenance
  const pools = poolStats()
  const disk = diskStats()
  const activeVideos = activeDownloadCount()
  const activePhotos = activePhotoJobCount()

  const diskLow = !!(disk && disk.totalBytes > 0 && disk.freeBytes / disk.totalBytes < 0.12)
  const queueBusy =
    pools.info.queued >= Math.max(4, Math.floor(pools.info.maxQueue * 0.5)) ||
    pools.download.queued >= Math.max(3, Math.floor(pools.download.maxQueue * 0.5)) ||
    activeVideos >= 6

  const downloadsStatus: ServiceHealth = maint.enabled
    ? 'maintenance'
    : diskLow
      ? 'degraded'
      : queueBusy
        ? 'busy'
        : 'operational'

  const photosStatus: ServiceHealth = maint.enabled
    ? 'maintenance'
    : diskLow
      ? 'degraded'
      : activePhotos >= 2
        ? 'busy'
        : 'operational'

  const bySite = summary.today.bySite
  const services = {
    downloads: downloadsStatus,
    photos: photosStatus,
    youtube: platformHealth('youtube', bySite, maint.enabled),
    x: platformHealth('x', bySite, maint.enabled),
    instagram: platformHealth('instagram', bySite, maint.enabled),
    tiktok: platformHealth('tiktok', bySite, maint.enabled),
  }

  let overall: OverallHealth = 'online'
  let label = 'Online · Stable'
  if (maint.enabled) {
    overall = 'maintenance'
    label = 'Maintenance'
  } else if (
    downloadsStatus === 'degraded' ||
    photosStatus === 'degraded' ||
    Object.values(services).some((s) => s === 'degraded')
  ) {
    overall = 'degraded'
    label = 'Partial Issue'
  } else if (downloadsStatus === 'busy' || photosStatus === 'busy') {
    overall = 'busy'
    label = 'High Load'
  }

  return NextResponse.json(
    {
      overall,
      label,
      maintenanceMessage: maint.enabled ? maint.message : undefined,
      services,
      checkedAt: Date.now(),
    },
    {
      headers: {
        'Cache-Control': 'public, max-age=10, s-maxage=15',
      },
    },
  )
}
