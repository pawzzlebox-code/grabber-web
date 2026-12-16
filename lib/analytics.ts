// Lightweight, zero-tracker local analytics, maintenance-mode state, and
// zero-friction bug-report store for the /admin dashboard.
//
// Persists to a single JSON file in DATA_DIR (default: /tmp/grabber-public-data
// or /data in Docker) so stats & bug reports survive daily container restarts.
// Never stores raw user IP addresses or cookies.

import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'

export type PlatformKey = 'youtube' | 'x' | 'instagram' | 'tiktok' | 'other'
export type EventKind = 'info' | 'download' | 'direct' | 'photo' | 'error'
export type ActivityStage = 'info' | 'download' | 'photo' | 'direct' | 'webcodecs' | 'share'
export type PlatformServiceHealth = 'operational' | 'busy' | 'degraded' | 'maintenance'

export function evaluatePlatformHealth(
  site: PlatformKey,
  recentOutcomes: Record<PlatformKey, boolean[]> | undefined,
  todayBySite: Record<PlatformKey, { ok: number; err: number }>,
  last7dBySite: Record<PlatformKey, { ok: number; err: number }>,
  maintenance: boolean,
  dependencyUnhealthy = false,
): PlatformServiceHealth {
  if (maintenance) return 'maintenance'
  if (dependencyUnhealthy) return 'degraded'

  const recent = recentOutcomes?.[site] || []
  if (recent.length >= 2) {
    const lastTwoFailed = !recent[recent.length - 1] && !recent[recent.length - 2]
    if (lastTwoFailed) return 'degraded'
    if (recent.length >= 4) {
      const failures = recent.filter((ok) => !ok).length
      if (failures / recent.length >= 0.55) return 'degraded'
    }
    return 'operational'
  }

  const today = todayBySite[site]
  const todayTotal = (today?.ok || 0) + (today?.err || 0)
  const stats = todayTotal > 0 ? today : last7dBySite[site]
  if (!stats) return 'operational'
  const total = stats.ok + stats.err
  if (stats.ok === 0 && stats.err >= 2) return 'degraded'
  if (total >= 4 && stats.err / total >= 0.55) return 'degraded'
  return 'operational'
}

export interface DailyBucket {
  date: string // YYYY-MM-DD (UTC)
  info: number
  download: number
  direct: number
  photo: number
  error: number
  bySite: Record<PlatformKey, { ok: number; err: number }>
}

export interface BugReport {
  id: string
  createdAt: number
  status: 'open' | 'resolved'
  kind?: 'bug' | 'feature'
  category?: string
  note: string
  url?: string
  errorText?: string
  platform?: string
  webCodecs?: boolean
  userAgent?: string
}

export interface ActivityEntry {
  id: string
  at: number
  kind: EventKind
  stage: ActivityStage
  platform: PlatformKey
  ok: boolean
  url?: string
  detail?: string
  ms?: number
  device?: string
}

export interface MaintenanceState {
  enabled: boolean
  message: string
}

interface PersistedState {
  days: Record<string, DailyBucket>
  errorReasons: Record<string, number>
  recentOutcomes: Record<PlatformKey, boolean[]>
  reports: BugReport[]
  activity: ActivityEntry[]
  maintenance: MaintenanceState
}

const MAX_DAYS_RETAINED = 60
const MAX_BUG_REPORTS = 200
const MAX_ACTIVITY_LOG = 150
const MAX_ERROR_BUCKETS = 30
const MAX_RECENT_OUTCOMES = 8

function dataFilePath(): string {
  const dir = (process.env.DATA_DIR || path.join(os.tmpdir(), 'grabber-public-data')).trim()
  if (!fs.existsSync(dir)) {
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  }
  return path.join(dir, 'admin-state.json')
}

function emptyBySite(): Record<PlatformKey, { ok: number; err: number }> {
  return {
    youtube: { ok: 0, err: 0 },
    x: { ok: 0, err: 0 },
    instagram: { ok: 0, err: 0 },
    tiktok: { ok: 0, err: 0 },
    other: { ok: 0, err: 0 },
  }
}

function emptyRecentOutcomes(): Record<PlatformKey, boolean[]> {
  return {
    youtube: [],
    x: [],
    instagram: [],
    tiktok: [],
    other: [],
  }
}

function emptyState(): PersistedState {
  return {
    days: {},
    errorReasons: {},
    recentOutcomes: emptyRecentOutcomes(),
    reports: [],
    activity: [],
    maintenance: { enabled: false, message: 'Grabber is briefly down for maintenance. Back in a few minutes.' },
  }
}

export function classifyPlatform(rawUrl?: string): PlatformKey {
  if (!rawUrl) return 'other'
  try {
    const h = new URL(rawUrl).hostname.toLowerCase().replace(/^(www|m|mobile)\./, '')
    if (h === 'youtube.com' || h === 'youtu.be' || h.endsWith('.youtube.com')) return 'youtube'
    if (h === 'x.com' || h === 'twitter.com' || h === 't.co' || h.endsWith('.twitter.com')) return 'x'
    if (h === 'instagram.com' || h.endsWith('.instagram.com')) return 'instagram'
    if (h === 'tiktok.com' || h.endsWith('.tiktok.com')) return 'tiktok'
    return 'other'
  } catch {
    return 'other'
  }
}

function todayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10)
}

function normalizeErrorReason(raw?: string): string {
  if (!raw) return 'Unknown error'
  const lower = raw.toLowerCase()
  if (/rate.?limit|429|too many/.test(lower)) return 'Rate limited / 429'
  if (/private|login|sign in|authentication/.test(lower)) return 'Private / login required'
  if (/geo.?restrict|country/.test(lower)) return 'Geo-restricted'
  if (/live stream/.test(lower)) return 'Live stream unsupported'
  if (/duration|filesize|maximum size|exceeds|too large/.test(lower)) return 'Over size/duration limit'
  if (/stall|timed out|timeout/.test(lower)) return 'Timed out / stalled'
  if (/unavailable|removed|does not exist|404|410/.test(lower)) return 'Unavailable / removed'
  if (/unsupported url|url is not supported|channel and playlist|no video could be found|no downloadable media/.test(lower)) return 'Unsupported URL'
  return raw.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 48).trim() || 'Other error'
}

/**
 * Returns true when an error reflects user/content eligibility (e.g. deleted 404,
 * private post, live stream, channel URL, over 45-min cap) rather than an extractor,
 * PO-token, or upstream rate-limit outage — preventing user 404 links from poisoning
 * public `/api/status` into `"degraded"` (HIGH-05).
 */
export function isUserContentRejection(raw?: string): boolean {
  if (!raw) return false
  const lower = raw.toLowerCase().trim()
  if (lower === 'cancelled') return true
  return (
    /unavailable|has been removed|does not exist|\b404\b|\b410\b|suspended/.test(lower) ||
    /private|requires a login|login required|requires authentication|members-only|age.?restricted|protected/.test(lower) ||
    /geo.?restrict|not available in your country|withheld/.test(lower) ||
    /url is not supported|unsupported url|channel and playlist|no video could be found|no downloadable media found/.test(lower) ||
    /live streams? are not supported/.test(lower) ||
    /duration limit|maximum size limit|max-filesize|exceeds the \d+-minute|too large/.test(lower)
  )
}

function sanitizeLoadedErrorReasons(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      out[k] = Math.floor(v)
    }
  }
  return out
}

export class AnalyticsStore {
  private state: PersistedState
  private readonly filePath: string | null
  private saveTimer: ReturnType<typeof setTimeout> | null = null

  constructor(filePath?: string | null) {
    this.filePath = filePath === undefined ? dataFilePath() : filePath
    this.state = this.load()
  }

  private load(): PersistedState {
    if (!this.filePath) return emptyState()
    try {
      if (!fs.existsSync(this.filePath)) return emptyState()
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'))
      const rawOutcomes = parsed?.recentOutcomes && typeof parsed.recentOutcomes === 'object'
        ? parsed.recentOutcomes
        : {}
      const recentOutcomes = emptyRecentOutcomes()
      for (const k of Object.keys(recentOutcomes) as PlatformKey[]) {
        if (Array.isArray(rawOutcomes[k])) {
          recentOutcomes[k] = rawOutcomes[k].filter((x: unknown) => typeof x === 'boolean').slice(-MAX_RECENT_OUTCOMES)
        }
      }
      return {
        days: parsed?.days && typeof parsed.days === 'object' ? parsed.days : {},
        errorReasons: sanitizeLoadedErrorReasons(parsed?.errorReasons),
        recentOutcomes,
        reports: Array.isArray(parsed?.reports) ? parsed.reports.slice(0, MAX_BUG_REPORTS) : [],
        activity: Array.isArray(parsed?.activity) ? parsed.activity.slice(0, MAX_ACTIVITY_LOG) : [],
        maintenance: parsed?.maintenance && typeof parsed.maintenance === 'object'
          ? {
              enabled: Boolean(parsed.maintenance.enabled),
              message: String(parsed.maintenance.message || 'Briefly down for maintenance.'),
            }
          : emptyState().maintenance,
      }
    } catch {
      return emptyState()
    }
  }

  private scheduleSave(immediate = false) {
    if (!this.filePath) return
    if (immediate) {
      if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null }
      this.flush()
      return
    }
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.flush()
    }, 3000)
    this.saveTimer.unref?.()
  }

  flush() {
    if (!this.filePath) return
    try {
      const dir = path.dirname(this.filePath)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      const tmp = `${this.filePath}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf-8')
      fs.renameSync(tmp, this.filePath)
    } catch {}
  }

  private bucketFor(date: string): DailyBucket {
    let b = this.state.days[date]
    if (!b) {
      b = { date, info: 0, download: 0, direct: 0, photo: 0, error: 0, bySite: emptyBySite() }
      this.state.days[date] = b
      // Prune oldest days beyond MAX_DAYS_RETAINED
      const keys = Object.keys(this.state.days).sort()
      while (keys.length > MAX_DAYS_RETAINED) {
        const oldest = keys.shift()
        if (oldest) delete this.state.days[oldest]
      }
    }
    return b
  }

  recordActivity(input: {
    kind: EventKind
    stage: ActivityStage
    ok: boolean
    url?: string
    detail?: string
    ms?: number
    device?: string
    now?: number
  }): ActivityEntry {
    const entry: ActivityEntry = {
      id: crypto.randomBytes(5).toString('hex'),
      at: input.now ?? Date.now(),
      kind: input.kind,
      stage: input.stage,
      platform: classifyPlatform(input.url),
      ok: input.ok,
      url: input.url ? input.url.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 400) : undefined,
      detail: input.detail ? input.detail.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 240) : undefined,
      ms: typeof input.ms === 'number' && Number.isFinite(input.ms) && input.ms >= 0 ? Math.round(input.ms) : undefined,
      device: input.device ? input.device.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 48) : undefined,
    }
    this.state.activity.unshift(entry)
    if (this.state.activity.length > MAX_ACTIVITY_LOG) {
      this.state.activity.length = MAX_ACTIVITY_LOG
    }
    this.scheduleSave(false)
    return entry
  }

  listActivity(): ActivityEntry[] {
    return this.state.activity
  }

  clearActivity() {
    this.state.activity = []
    this.scheduleSave(true)
  }

  recordEvent(
    kind: EventKind,
    opts?: {
      url?: string
      errorReason?: string
      now?: number
      stage?: ActivityStage
      detail?: string
      ms?: number
      device?: string
      skipActivity?: boolean
    },
  ) {
    const b = this.bucketFor(todayKey(opts?.now))
    const site = classifyPlatform(opts?.url)
    b[kind]++
    if (!this.state.recentOutcomes[site]) {
      this.state.recentOutcomes[site] = []
    }
    if (kind === 'error') {
      const contentRejection = isUserContentRejection(opts?.errorReason)
      if (!contentRejection) {
        b.bySite[site].err++
        this.state.recentOutcomes[site].push(false)
      }
      const key = normalizeErrorReason(opts?.errorReason)
      if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
        const prev = Object.hasOwn(this.state.errorReasons, key) ? this.state.errorReasons[key] : 0
        this.state.errorReasons[key] = prev + 1
      }
      const entries = Object.entries(this.state.errorReasons)
        .filter(([, count]) => typeof count === 'number' && Number.isFinite(count))
        .sort((a, b2) => b2[1] - a[1])
        .slice(0, MAX_ERROR_BUCKETS)
      this.state.errorReasons = Object.fromEntries(entries)
    } else {
      if (kind === 'download' || kind === 'direct' || kind === 'photo') {
        b.bySite[site].ok++
      }
      this.state.recentOutcomes[site].push(true)
    }
    if (this.state.recentOutcomes[site].length > MAX_RECENT_OUTCOMES) {
      this.state.recentOutcomes[site] = this.state.recentOutcomes[site].slice(-MAX_RECENT_OUTCOMES)
    }
    if (!opts?.skipActivity) {
      const stage: ActivityStage = opts?.stage || (kind === 'error' ? 'download' : kind)
      const detail = opts?.detail || (kind === 'error' ? opts?.errorReason : undefined)
      this.recordActivity({
        kind,
        stage,
        ok: kind !== 'error',
        url: opts?.url,
        detail,
        ms: opts?.ms,
        device: opts?.device,
        now: opts?.now,
      })
    } else {
      this.scheduleSave(false)
    }
  }

  addBugReport(input: {
    kind?: 'bug' | 'feature'
    category?: string
    note: string
    url?: string
    errorText?: string
    platform?: string
    webCodecs?: boolean
    userAgent?: string
  }): BugReport {
    const report: BugReport = {
      id: crypto.randomBytes(6).toString('hex'),
      createdAt: Date.now(),
      status: 'open',
      kind: input.kind === 'feature' ? 'feature' : 'bug',
      category: input.category ? input.category.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 60) : undefined,
      note: input.note.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, 1000),
      url: input.url ? input.url.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 500) : undefined,
      errorText: input.errorText ? input.errorText.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 300) : undefined,
      platform: input.platform ? input.platform.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80) : undefined,
      webCodecs: typeof input.webCodecs === 'boolean' ? input.webCodecs : undefined,
      userAgent: input.userAgent ? input.userAgent.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 220) : undefined,
    }
    this.state.reports.unshift(report)
    while (this.state.reports.length > MAX_BUG_REPORTS) {
      // Evict oldest resolved report first so spam cannot wipe open bug reports (HIGH-05)
      let resolvedIdx = -1
      for (let i = this.state.reports.length - 1; i >= 0; i--) {
        if (this.state.reports[i].status === 'resolved') {
          resolvedIdx = i
          break
        }
      }
      if (resolvedIdx !== -1) {
        this.state.reports.splice(resolvedIdx, 1)
      } else {
        this.state.reports.pop()
      }
    }
    this.scheduleSave(true)
    return report
  }

  listBugReports(): BugReport[] {
    return this.state.reports
  }

  setBugReportStatus(id: string, status: 'open' | 'resolved'): boolean {
    const r = this.state.reports.find(item => item.id === id)
    if (!r) return false
    r.status = status
    this.scheduleSave(true)
    return true
  }

  deleteBugReport(id: string): boolean {
    const idx = this.state.reports.findIndex(item => item.id === id)
    if (idx === -1) return false
    this.state.reports.splice(idx, 1)
    this.scheduleSave(true)
    return true
  }

  getMaintenance(): MaintenanceState {
    return { ...this.state.maintenance }
  }

  setMaintenance(next: Partial<MaintenanceState>): MaintenanceState {
    if (typeof next.enabled === 'boolean') this.state.maintenance.enabled = next.enabled
    if (typeof next.message === 'string') {
      const cleaned = next.message.trim().slice(0, 240)
      if (cleaned) this.state.maintenance.message = cleaned
    }
    this.scheduleSave(true)
    return this.getMaintenance()
  }

  summary(now = Date.now()) {
    const today = todayKey(now)
    const keysDesc = Object.keys(this.state.days).sort().reverse()
    const sumWindow = (daysBack: number | null) => {
      const cutoff = daysBack === null ? '' : todayKey(now - (daysBack - 1) * 86400_000)
      const totals = { info: 0, download: 0, direct: 0, photo: 0, error: 0 }
      const bySite = emptyBySite()
      for (const k of keysDesc) {
        if (cutoff && k < cutoff) continue
        const b = this.state.days[k]
        totals.info += b.info
        totals.download += b.download
        totals.direct += b.direct
        totals.photo += b.photo
        totals.error += b.error
        for (const site of Object.keys(bySite) as PlatformKey[]) {
          bySite[site].ok += b.bySite?.[site]?.ok || 0
          bySite[site].err += b.bySite?.[site]?.err || 0
        }
      }
      return { ...totals, bySite }
    }

    const recentDays = keysDesc.slice(0, 14).reverse().map(k => this.state.days[k])
    const topErrors = Object.entries(this.state.errorReasons)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([reason, count]) => ({ reason, count }))

    return {
      today: this.state.days[today] || { date: today, info: 0, download: 0, direct: 0, photo: 0, error: 0, bySite: emptyBySite() },
      last7d: sumWindow(7),
      last30d: sumWindow(30),
      allTime: sumWindow(null),
      recentDays,
      recentOutcomes: this.state.recentOutcomes,
      topErrors,
      openReports: this.state.reports.filter(r => r.status === 'open').length,
      totalReports: this.state.reports.length,
      maintenance: this.getMaintenance(),
    }
  }
}

export const analytics = new AnalyticsStore()
