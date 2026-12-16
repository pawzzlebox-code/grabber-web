// Public lightweight live system status endpoint.
// Exposes high-level operational health (never internal paths, IPs, secrets, or
// raw traffic counts) so the top-left console indicator reflects real status.

import { NextResponse } from 'next/server'
import { analytics, evaluatePlatformHealth, type PlatformKey } from '@/lib/analytics'
import { activeDownloadCount, diskStats } from '@/lib/downloads'
import { activePhotoJobCount } from '@/lib/photos'
import { poolStats, warmPools } from '@/lib/ytdlp-pool'

export const dynamic = 'force-dynamic'

export type ServiceHealth = 'operational' | 'busy' | 'degraded' | 'maintenance'
export type OverallHealth = 'online' | 'busy' | 'degraded' | 'maintenance'

let potReachableCache: { ok: boolean; checkedAt: number } | null = null
const POT_CHECK_TTL_MS = 30_000
const POT_NEGATIVE_TTL_MS = 3_000

async function isPotSidecarHealthy(): Promise<boolean> {
  const base = (process.env.BGUTIL_POT_BASE_URL || '').trim()
  if (!base) return true
  const now = Date.now()
  if (potReachableCache) {
    const ttl = potReachableCache.ok ? POT_CHECK_TTL_MS : POT_NEGATIVE_TTL_MS
    if (now - potReachableCache.checkedAt < ttl) {
      return potReachableCache.ok
    }
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 1500)
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/ping`, { signal: ac.signal })
    // bgutil-pot responds HTTP 200 on /ping (or 404 on unknown route — any HTTP response proves reachability)
    const ok = res.status < 500
    potReachableCache = { ok, checkedAt: now }
    return ok
  } catch {
    potReachableCache = { ok: false, checkedAt: now }
    return false
  } finally {
    clearTimeout(timer)
  }
}

export async function GET() {
  // Pre-warm both Python info and download worker pools in the background so
  // neither the first preview nor the first server download pays cold spawn latency.
  try { warmPools() } catch {}

  const [potOk] = await Promise.all([isPotSidecarHealthy()])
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

  const todayBySite = summary.today.bySite
  const last7dBySite = summary.last7d.bySite
  const recentOutcomes = summary.recentOutcomes
  const services = {
    downloads: downloadsStatus,
    photos: photosStatus,
    youtube: evaluatePlatformHealth('youtube', recentOutcomes, todayBySite, last7dBySite, maint.enabled, !potOk),
    x: evaluatePlatformHealth('x', recentOutcomes, todayBySite, last7dBySite, maint.enabled),
    instagram: evaluatePlatformHealth('instagram', recentOutcomes, todayBySite, last7dBySite, maint.enabled),
    tiktok: evaluatePlatformHealth('tiktok', recentOutcomes, todayBySite, last7dBySite, maint.enabled),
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
