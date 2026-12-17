import { spawn, ChildProcess } from 'child_process'
import path from 'path'
import fs from 'fs'
import os from 'os'
import { dispatchDownload, dispatchExtractInfo, QueueFullError } from './ytdlp-pool'
import { isContainedRegularFile, isUuidV4, sanitizePublicError } from './security'
import { BoundedCache } from './cache'
import { canonicalizeCacheUrl } from './url-canonical'
import { ipConcurrency, pickFallbackProxy, redactProxyUrl } from './rate-limit'
import { analytics } from './analytics'
import { mintStreamToken } from './turnstile'
import {
  cleanTweetBodyText,
  displayHeight,
  extractFxTranslation,
  isTranslatableLang,
  isTrustedTwitterCdnUrl,
  mergeFxEnrichmentIntoCard,
  parseSyndicationTweetPayload,
  parseVariantDimensions,
  sanitizeTweetAvatarUrl,
  type TweetCardMeta,
  type TweetVerifiedType,
} from './twitter-fast'

// Upstream failures that indicate our direct/IPv6 egress was rate-limited or
// blocked — worth retrying once through FALLBACK_PROXY_URLS when configured.
const UPSTREAM_BLOCK_RE = /429|too many requests|rate.?limit|http error 403|sign in to confirm you.?re not a bot|empty media|blocked|connection reset|econnreset/i

export { QueueFullError }

export class ServerBusyError extends Error {
  readonly statusCode = 503
  constructor(message: string) {
    super(message)
    this.name = 'ServerBusyError'
  }
}

export class PhotoFallbackSignal extends Error {
  constructor(message = 'No video could be found in this tweet.') {
    super(message)
    this.name = 'PhotoFallbackSignal'
  }
}

export interface VideoInfo {
  id: string
  title: string
  thumbnail: string
  duration: number
  // `best` marks the top pill — highest resolution, downloaded via the
  // resilient best-chain rather than a height cap.
  // `directUrl` (X only) is the complete MP4 that pill would download, on a
  // CDN the browser may fetch from itself — see buildFormats.
  formats: {
    formatId: string
    label: string
    ext: string
    filesize?: number
    best?: boolean
    directUrl?: string
    streamToken?: string
  }[]
  url: string
  playlistIndex?: number
  // Author + publish date for the metadata row (e.g. "@AbsoluteBruno · Mar 12").
  uploader?: string
  uploadDate?: string // yt-dlp upload_date, YYYYMMDD
  // Rich X/Twitter tweet metadata for 1-tap 9:16 Tweet Card video rendering.
  tweetCard?: TweetCardMeta
  // True when X/Twitter reports the media as an animated_gif (stored as silent MP4).
  isGif?: boolean
}

export interface DownloadJob {
  id: string
  url: string
  // Set by cancelDownload before it kills the worker. The pool reports that
  // kill as an ordinary failure ("worker exited … SIGKILL"), which the retry
  // logic would otherwise answer by downloading the whole thing again in the
  // background — with the job already gone and nobody waiting for it.
  cancelled?: boolean
  title: string
  thumbnail: string
  status: 'pending' | 'downloading' | 'converting' | 'subtitling' | 'done' | 'error'
  percent: number
  speed: string
  eta: string
  totalSize: string
  filePath?: string
  fileName?: string
  error?: string
  listeners: Set<(data: any) => void>
  createdAt: number
  finishedAt?: number
  deliveredAt?: number
  process?: ChildProcess
  cancel?: () => void
  stallTimer?: ReturnType<typeof setInterval>
  deleteTimer?: ReturnType<typeof setTimeout>
  duration?: number
  logs: string[]
  srt?: string
  // Source video codec (e.g. "h264", "vp9", "av1"). Set after yt-dlp
  // finishes. The client uses this to decide whether to run WebCodecs
  // for iOS-compat transcoding — much faster than the droplet's CPU.
  sourceCodec?: string
  // --- Diagnostics (surfaced by the Build-number debug dump) ---
  // The Python traceback from the worker on the last failure, if any.
  traceback?: string
  // Per-attempt context: what we actually handed yt-dlp. Lets the terminal
  // dump answer "did it use the proxy? which format? cookies?" at a glance.
  debugInfo?: {
    url: string
    format: string
    proxy?: string
    cookies: boolean
    attempts: number
    lastErrorAt?: number
  }
}

const downloads = new Map<string, DownloadJob>()
const TEMP_DIR = path.join(os.tmpdir(), 'grabber-downloads')

// Ephemeral storage & resource caps (Stage 2)
const MIN_FREE_BYTES = parseInt(process.env.MIN_FREE_BYTES || String(200 * 1024 * 1024), 10) // 200 MB floor
const MAX_TEMP_BYTES = parseInt(process.env.MAX_TEMP_BYTES || String(2 * 1024 * 1024 * 1024), 10) // 2 GB temp budget
const JOB_MAX_AGE_MS = parseInt(process.env.JOB_MAX_AGE_MS || String(15 * 60 * 1000), 10) // 15 min hard TTL
const POST_DELIVERY_GRACE_MS = parseInt(process.env.POST_DELIVERY_GRACE_MS || String(2 * 60 * 1000), 10) // 2 min grace after stream
const MAX_FILESIZE_BYTES = parseInt(process.env.MAX_FILESIZE_BYTES || String(500 * 1024 * 1024), 10) // 500 MB
const MAX_DURATION_SEC = parseInt(process.env.MAX_DURATION_SEC || '2700', 10) // 45 min
const ENABLE_SERVER_TRANSCODE = process.env.ENABLE_SERVER_TRANSCODE === 'true'

// Returns free bytes on the TEMP_DIR filesystem, or null if it can't tell
// (in which case callers should proceed rather than block).
function freeDiskBytes(): number | null {
  try {
    // fs.statfsSync is available on Node 18.15+. bavail = blocks available to
    // unprivileged users; bsize = block size.
    const st = (fs as any).statfsSync?.(TEMP_DIR)
    if (st && typeof st.bavail === 'number' && typeof st.bsize === 'number') {
      return st.bavail * st.bsize
    }
  } catch {}
  return null
}

export { TEMP_DIR }

// Delete every file belonging to a job. yt-dlp names all of a job's outputs
// (final file + .fNNN fragments + .part + .temp.* leftovers) with the job id
// prefix, so a prefix sweep catches partial/interrupted downloads too.
function cleanupJobFiles(id: string) {
  if (!isUuidV4(id)) return
  try {
    if (!fs.existsSync(TEMP_DIR)) return
    for (const name of fs.readdirSync(TEMP_DIR)) {
      if (name.startsWith(`${id}_`)) {
        try { fs.unlinkSync(path.join(TEMP_DIR, name)) } catch {}
      }
    }
  } catch {}
}

// Bytes used by the downloads temp dir.
export function downloadsDirBytes(): number {
  let total = 0
  try {
    if (!fs.existsSync(TEMP_DIR)) return 0
    for (const name of fs.readdirSync(TEMP_DIR)) {
      try {
        const st = fs.statSync(path.join(TEMP_DIR, name))
        if (st.isFile()) total += st.size
      } catch {}
    }
  } catch {}
  return total
}

// Whole-filesystem stats for the disk the temp dir lives on.
export function diskStats(): { totalBytes: number; freeBytes: number } | null {
  try {
    const st = (fs as any).statfsSync?.(TEMP_DIR)
    if (st && typeof st.blocks === 'number' && typeof st.bavail === 'number' && typeof st.bsize === 'number') {
      return { totalBytes: st.blocks * st.bsize, freeBytes: st.bavail * st.bsize }
    }
  } catch {}
  return null
}

// Reclaim disk by deleting everything in TEMP_DIR that ISN'T owned by a
// currently in-progress download.
export function reclaimDiskSpace(): number {
  let freed = 0
  try {
    if (!fs.existsSync(TEMP_DIR)) return 0
    // Prefixes of downloads still running — never touch their files.
    const activePrefixes: string[] = []
    for (const [jid, j] of downloads) {
      if (j.status === 'downloading' || j.status === 'converting' || j.status === 'subtitling') {
        activePrefixes.push(`${jid}_`)
      }
    }
    for (const name of fs.readdirSync(TEMP_DIR)) {
      if (activePrefixes.some(p => name.startsWith(p))) continue
      const full = path.join(TEMP_DIR, name)
      try {
        const sz = fs.statSync(full).size
        fs.unlinkSync(full)
        freed += sz
      } catch {}
    }
    // Drop reclaimed jobs from the registry so /api/file/:id 404s cleanly.
    for (const [jid, j] of downloads) {
      const stillActive = j.status === 'downloading' || j.status === 'converting' || j.status === 'subtitling'
      if (!stillActive) downloads.delete(jid)
    }
    if (freed > 0) console.log(`[downloads] reclaimed ${(freed / 1e9).toFixed(2)}GB of completed/orphaned files`)
  } catch {}
  return freed
}

function proxyArgs(url?: string): string[] {
  const proxy = process.env.PROXY_URL
  if (!proxy) return []
  // Bypass the proxy for sites that work fine from the droplet's raw IP
  // but get extra-aggressively bot-flagged through Cloudflare WARP exits.
  // YouTube especially treats WARP IPs as suspicious and returns the
  // "Sign in to confirm you're not a bot" wall.
  if (url) {
    try {
      const host = new URL(url).hostname.replace('www.', '')
      const bypassHosts = [
        'twitter.com', 'x.com', 't.co',
        'instagram.com',
        'youtube.com', 'youtu.be', 'm.youtube.com',
        // Pornhub downloads HLS via curl_cffi impersonation, which crashes
        // (SIGABRT / "double free") when forced through the SOCKS5 WARP proxy.
        // It works cleanly direct from the droplet's own IP, so bypass it.
        'pornhub.com', 'phncdn.com',
      ]
      if (bypassHosts.some(h => host === h || host.endsWith('.' + h))) return []
    } catch {}
  }
  return ['--proxy', proxy]
}

// Ensure temp dir exists
if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true })
}

function isJobActive(j: DownloadJob): boolean {
  return j.status === 'pending' || j.status === 'downloading' || j.status === 'converting' || j.status === 'subtitling'
}

/**
 * Evict expired completed/errored jobs and orphaned temp files older than
 * JOB_MAX_AGE_MS (15 min), and prune expired infoCache entries.
 * Exported so unit tests can invoke deterministically.
 */
export function sweepExpiredDownloads(now = Date.now()): { removedJobs: number; removedOrphans: number } {
  let removedJobs = 0
  let removedOrphans = 0

  for (const [id, job] of downloads) {
    if (isJobActive(job)) continue
    const refTime = job.finishedAt || job.createdAt
    if (now - refTime >= JOB_MAX_AGE_MS) {
      deleteDownload(id)
      removedJobs++
    }
  }

  if (fs.existsSync(TEMP_DIR)) {
    const activePrefixes: string[] = []
    for (const [jid, j] of downloads) {
      if (isJobActive(j)) activePrefixes.push(`${jid}_`)
    }
    let entries: string[] = []
    try { entries = fs.readdirSync(TEMP_DIR) } catch {}
    for (const name of entries) {
      if (activePrefixes.some(p => name.startsWith(p))) continue
      const full = path.join(TEMP_DIR, name)
      let stat: fs.Stats
      try { stat = fs.statSync(full) } catch { continue }
      if (!stat.isFile()) continue
      if (now - stat.mtimeMs < JOB_MAX_AGE_MS) continue
      try {
        fs.unlinkSync(full)
        removedOrphans++
      } catch {}
    }
  }

  infoCache.prune(now)
  return { removedJobs, removedOrphans }
}

/**
 * Keep temp storage below MAX_TEMP_BYTES and above MIN_FREE_BYTES by evicting
 * oldest delivered jobs first, then oldest finished jobs + orphans.
 * Returns true if space is available, false if active downloads alone saturate disk.
 */
export function enforceDiskBudget(maxTempBytes = MAX_TEMP_BYTES, minFreeBytes = MIN_FREE_BYTES): boolean {
  const overBudget = () => {
    const used = downloadsDirBytes()
    const free = freeDiskBytes()
    return used >= maxTempBytes || (free !== null && free < minFreeBytes)
  }

  if (!overBudget()) return true

  // 1. Evict delivered jobs first (oldest delivered first)
  const delivered = Array.from(downloads.values())
    .filter(j => !isJobActive(j) && j.deliveredAt)
    .sort((a, b) => (a.deliveredAt || 0) - (b.deliveredAt || 0))
  for (const j of delivered) {
    deleteDownload(j.id)
    if (!overBudget()) return true
  }

  // 2. Evict remaining finished/errored jobs (oldest first) + orphans
  const finished = Array.from(downloads.values())
    .filter(j => !isJobActive(j))
    .sort((a, b) => (a.finishedAt || a.createdAt) - (b.finishedAt || b.createdAt))
  for (const j of finished) {
    deleteDownload(j.id)
    if (!overBudget()) return true
  }

  reclaimDiskSpace()
  return !overBudget()
}

// Run ephemeral sweeper every 60 seconds (.unref() so tests/CLI exit cleanly).
const sweepInterval = setInterval(() => {
  try { sweepExpiredDownloads() } catch {}
}, 60 * 1000)
sweepInterval.unref?.()

export function getDownload(id: string): DownloadJob | undefined {
  return downloads.get(id)
}

export function deleteDownload(id: string) {
  const job = downloads.get(id)
  if (!job) return
  if (job.stallTimer) { clearInterval(job.stallTimer); job.stallTimer = undefined }
  if (job.deleteTimer) { clearTimeout(job.deleteTimer); job.deleteTimer = undefined }
  if (job.filePath && fs.existsSync(job.filePath)) {
    try { fs.unlinkSync(job.filePath) } catch {}
  }
  cleanupJobFiles(id)
  downloads.delete(id)
}

/**
 * Schedule deletion of a completed job shortly after the client finishes
 * receiving the file (2-min grace for accidental mobile share-sheet dismiss).
 */
export function markDownloadDelivered(id: string, graceMs = POST_DELIVERY_GRACE_MS) {
  const job = downloads.get(id)
  if (!job) return
  job.deliveredAt = Date.now()
  if (job.deleteTimer) clearTimeout(job.deleteTimer)
  job.deleteTimer = setTimeout(() => deleteDownload(id), graceMs)
  job.deleteTimer.unref?.()
}

export function forgetJob(id: string) {
  deleteDownload(id)
}

export function getAllDownloads(): DownloadJob[] {
  return Array.from(downloads.values()).map(({ process, listeners, ...rest }) => rest as any)
}

/** Active (in-flight) video jobs, for internal loopback idle checks. */
export function activeDownloadCount(): number {
  let active = 0
  for (const j of downloads.values()) {
    if (j.status === 'pending' || j.status === 'downloading' || j.status === 'converting' || j.status === 'subtitling') {
      active++
    }
  }
  return active
}

function notify(job: DownloadJob, data: any) {
  // Persist log messages to job state so polling clients can retrieve them
  if (data.type === 'log' && data.message) {
    job.logs.push(`[${new Date().toLocaleTimeString()}] ${data.message}`)
    if (job.logs.length > 100) job.logs.shift()
  }
  for (const listener of job.listeners) {
    try { listener(data) } catch {}
  }
}

function isTwitterUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace('www.', '')
    return host === 'twitter.com' || host === 'x.com' || host === 't.co'
  } catch { return false }
}

/**
 * Extract numeric tweet ID from standard x.com / twitter.com status URLs.
 * Returns null for shortlinks (t.co) or non-status URLs so yt-dlp handles them.
 */
function extractTweetId(url: string): string | null {
  try {
    const u = new URL(url)
    const host = u.hostname.toLowerCase().replace(/^(www|mobile|m)\./, '')
    if (host !== 'x.com' && host !== 'twitter.com') return null
    const m = /\/status(?:es)?\/(\d{6,25})/i.exec(u.pathname)
    return m ? m[1] : null
  } catch { return null }
}

function syndicationToken(tweetId: string): string {
  return ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '')
}

function attachStreamTokens(videos: VideoInfo[]): VideoInfo[] {
  const nowSec = Math.floor(Date.now() / 1000)
  return videos.map((v) => ({
    ...v,
    formats: v.formats.map((f) => {
      if (!f.directUrl) return f
      if (!isTrustedTwitterCdnUrl(f.directUrl)) {
        const { directUrl: _dropped, streamToken: _tok, ...safeFmt } = f
        return safeFmt
      }
      const tok = mintStreamToken(f.directUrl, nowSec)
      return tok ? { ...f, streamToken: tok } : f
    }),
  }))
}

// Bounded map of in-flight / recent FxTwitter enrichment promises keyed by tweetId
// so uncached FxTwitter + Grok translation (~1.5-2.5s) can finish in the background
// while `/api/info` returns the video in ~300ms, then serve instantly when the user
// clicks "Tweet Card (9:16)".
const fxEnrichInFlight = new Map<string, Promise<any | null>>()

function getOrStartFxEnrich(tweetId: string): Promise<any | null> {
  const existing = fxEnrichInFlight.get(tweetId)
  if (existing) return existing

  if (fxEnrichInFlight.size >= 150) {
    const oldest = fxEnrichInFlight.keys().next().value
    if (oldest) fxEnrichInFlight.delete(oldest)
  }

  const p = (async () => {
    const tw = await fetchFxTwitterTweet(tweetId, 6000)
    if (!tw) return null
    // FxTwitter's `/en` endpoint translates the outer tweet, but when an outer
    // tweet quotes a foreign-language tweet OR a truncated long Note Tweet,
    // fetch the quoted tweet directly so we get its full text & Grok translation.
    const q = tw.quote
    const quoteNeedsTranslation = Boolean(q && isTranslatableLang(q.lang) && !q.translation?.text)
    const quoteLooksTruncated = Boolean(
      q && (q.is_note_tweet || /(?:\.{3,}|…)\s*$/.test(String(q.text || '').trim())),
    )
    if (q && q.id && (quoteNeedsTranslation || quoteLooksTruncated)) {
      const qTw = await fetchFxTwitterTweet(String(q.id), 4500)
      if (qTw) {
        const nextText = typeof qTw.text === 'string' && qTw.text.length > String(q.text || '').length
          ? qTw.text
          : q.text
        tw.quote = {
          ...q,
          text: nextText,
          translation: qTw.translation?.text ? qTw.translation : q.translation,
        }
      }
    }
    return tw
  })()

  fxEnrichInFlight.set(tweetId, p)
  p.finally(() => {
    const t = setTimeout(() => {
      if (fxEnrichInFlight.get(tweetId) === p) fxEnrichInFlight.delete(tweetId)
    }, 30_000)
    t.unref?.()
  })
  return p
}

/**
 * Fetch raw tweet payload from api.fxtwitter.com/i/status/<id>/en.
 * Using `/en` returns exact `retweets` (omitted by syndication) plus X's own
 * Grok English translation on non-English tweets, with zero overhead on English.
 */
async function fetchFxTwitterTweet(tweetId: string, timeoutMs = 5000): Promise<any | null> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(`https://api.fxtwitter.com/i/status/${tweetId}/en`, {
      headers: { 'User-Agent': 'Grabber/1.0' },
      signal: ac.signal,
    })
    if (!res.ok) return null
    const payload = await res.json() as any
    return payload?.tweet || null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Parse video/GIF media items from an api.fxtwitter.com `tweet` object (handles
 * EU-withheld, geo-blocked, and age-gated tweets that X's EU edge tombstones).
 */
function parseFxTwitterTweet(tw: any, tweetId: string, url: string): VideoInfo[] | 'no_video' | null {
  if (!tw) return null

  const collectVideos = (t: any): any[] => {
    const m = t?.media
    if (!m) return []
    if (Array.isArray(m.videos) && m.videos.length > 0) return m.videos
    if (Array.isArray(m.all)) {
      return m.all.filter((item: any) => item && (item.type === 'video' || item.type === 'gif'))
    }
    return []
  }

  let targetTweet = tw
  let videoMedia = collectVideos(tw)
  if (videoMedia.length === 0 && tw.quote) {
    const qv = collectVideos(tw.quote)
    if (qv.length > 0) {
      targetTweet = tw.quote
      videoMedia = qv
    }
  }

  if (videoMedia.length === 0) {
    const hasPhotos =
      (Array.isArray(tw.media?.photos) && tw.media.photos.length > 0) ||
      (Array.isArray(tw.quote?.media?.photos) && tw.quote.media.photos.length > 0)
    return hasPhotos ? 'no_video' : null
  }

  const screenName = targetTweet.author?.screen_name
    ? `@${String(targetTweet.author.screen_name).replace(/^@/, '')}`
    : undefined
  const uploader = screenName || targetTweet.author?.name || undefined
  const rawText = cleanTweetBodyText(targetTweet.text)
  let uploadDate: string | undefined
  if (typeof targetTweet.created_timestamp === 'number' && targetTweet.created_timestamp > 0) {
    uploadDate = new Date(targetTweet.created_timestamp * 1000).toISOString().slice(0, 10).replace(/-/g, '')
  }

  const parseFxVerified = (author: any): TweetVerifiedType | undefined => {
    const t = typeof author?.verification?.type === 'string' ? author.verification.type.toLowerCase() : ''
    if (t === 'business') return 'gold'
    if (t === 'government') return 'gray'
    if (author?.verification?.verified) return 'blue'
    return undefined
  }
  const outerText = cleanTweetBodyText(tw.text).slice(0, 2000)
  const outerTr = extractFxTranslation(tw, outerText)
  const quoteText = tw.quote ? cleanTweetBodyText(tw.quote.text).slice(0, 2000) : ''
  const quoteTr = tw.quote ? extractFxTranslation(tw.quote, quoteText) : {}
  const videoInQuote = targetTweet !== tw
  const fxCard: TweetCardMeta | undefined = tw.author
    ? {
        authorName: String(tw.author.name || tw.author.screen_name || 'X User').slice(0, 80),
        authorHandle: tw.author.screen_name ? `@${String(tw.author.screen_name).replace(/^@/, '')}`.slice(0, 50) : '',
        avatarUrl: sanitizeTweetAvatarUrl(tw.author.avatar_url),
        verifiedType: parseFxVerified(tw.author),
        createdAt: typeof tw.created_timestamp === 'number' && tw.created_timestamp > 0
          ? new Date(tw.created_timestamp * 1000).toISOString()
          : (typeof tw.created_at === 'string' ? tw.created_at : undefined),
        text: outerText,
        translatedText: outerTr.translatedText,
        translatedFrom: outerTr.translatedFrom,
        replies: typeof tw.replies === 'number' && tw.replies >= 0 ? tw.replies : undefined,
        retweets: typeof tw.retweets === 'number' && tw.retweets >= 0 ? tw.retweets : undefined,
        likes: typeof tw.likes === 'number' && tw.likes >= 0 ? tw.likes : undefined,
        quote: tw.quote?.author
          ? {
              authorName: String(tw.quote.author.name || tw.quote.author.screen_name || 'X User').slice(0, 80),
              authorHandle: tw.quote.author.screen_name ? `@${String(tw.quote.author.screen_name).replace(/^@/, '')}`.slice(0, 50) : '',
              avatarUrl: sanitizeTweetAvatarUrl(tw.quote.author.avatar_url),
              verifiedType: parseFxVerified(tw.quote.author),
              createdAt: typeof tw.quote.created_timestamp === 'number' && tw.quote.created_timestamp > 0
                ? new Date(tw.quote.created_timestamp * 1000).toISOString()
                : (typeof tw.quote.created_at === 'string' ? tw.quote.created_at : undefined),
              text: quoteText,
              translatedText: quoteTr.translatedText,
              translatedFrom: quoteTr.translatedFrom,
            }
          : undefined,
        videoInQuote: videoInQuote || undefined,
        enriched: true,
      }
    : undefined

  const videos: VideoInfo[] = []
  for (let i = 0; i < videoMedia.length; i++) {
    const m = videoMedia[i]
    const isGif = m.type === 'gif'
    const fbW = typeof m.width === 'number' ? m.width : 0
    const fbH = typeof m.height === 'number' ? m.height : 0
    const fbMinor = fbW > 0 && fbH > 0 ? Math.min(fbW, fbH) : (fbH || fbW)

    const rawVariants: any[] = Array.isArray(m.variants)
      ? m.variants
      : (Array.isArray(m.formats) ? m.formats : [])

    const mp4s = rawVariants
      .filter((v) => v && isTrustedTwitterCdnUrl(v.url) && (v.content_type === 'video/mp4' || v.container === 'mp4'))
      .map((v) => {
        const parsed = parseVariantDimensions(v.url)
        const minorDim = parsed.minorDim || fbMinor
        const rawHeight = parsed.rawHeight || fbH || minorDim
        return {
          url: v.url as string,
          bitrate: typeof v.bitrate === 'number' ? v.bitrate : 0,
          minorDim,
          rawHeight,
        }
      })
      .sort((a, b) => (b.minorDim - a.minorDim) || (b.bitrate - a.bitrate))

    if (mp4s.length === 0 && isTrustedTwitterCdnUrl(m.url)) {
      const parsed = parseVariantDimensions(m.url)
      const minorDim = parsed.minorDim || fbMinor
      const rawHeight = parsed.rawHeight || fbH || minorDim
      mp4s.push({
        url: m.url,
        bitrate: 0,
        minorDim,
        rawHeight,
      })
    }
    if (mp4s.length === 0) return null

    const seen = new Set<string>()
    const formats: VideoInfo['formats'] = []
    for (const v of mp4s) {
      if (isGif || v.minorDim >= 360) {
        const label = isGif
          ? (v.minorDim > 0 ? `GIF · ${v.minorDim}p` : 'GIF')
          : displayHeight(v.minorDim)
        if (!seen.has(label)) {
          seen.add(label)
          formats.push({
            formatId: v.rawHeight > 0 ? `b[height<=${v.rawHeight}]` : 'b',
            label,
            ext: 'mp4',
            directUrl: v.url,
          })
        }
      }
    }
    if (formats.length > 0) {
      formats[0] = { ...formats[0], formatId: 'b', best: true, directUrl: mp4s[0].url }
    } else {
      const fallbackLabel = mp4s[0].minorDim > 0 ? displayHeight(mp4s[0].minorDim) : 'Best Quality'
      formats.push({
        formatId: 'b',
        label: fallbackLabel,
        ext: 'mp4',
        best: true,
        directUrl: mp4s[0].url,
      })
    }

    const durSec = typeof m.duration === 'number' && m.duration > 0 ? Math.round(m.duration) : 0
    const cleanTitle = rawText || (screenName ? `${screenName} video` : `X video ${i + 1}`)
    videos.push({
      id: videoMedia.length > 1 ? `${tweetId}_${i + 1}` : tweetId,
      title: cleanTitle.slice(0, 180),
      thumbnail: typeof m.thumbnail_url === 'string' ? m.thumbnail_url : '',
      duration: durSec,
      formats,
      url,
      playlistIndex: videoMedia.length > 1 ? i + 1 : undefined,
      uploader,
      uploadDate,
      tweetCard: fxCard,
      ...(isGif ? { isGif: true } : {}),
    })
  }

  return videos.length > 0 ? videos : null
}

/**
 * Fast-path (~250ms) metadata lookup for X/Twitter video tweets using Twitter's
 * public syndication JSON endpoint in parallel with api.fxtwitter.com (/en) so
 * every Tweet Card gets exact repost counts + Grok English translation with
 * minimal latency, plus seamless fallback for EU-withheld / age-gated tweets.
 */
async function tryFastTwitterInfo(url: string, cacheKey?: string): Promise<VideoInfo[] | 'no_video' | null> {
  const tweetId = extractTweetId(url)
  if (!tweetId) return null

  const fxPromise = getOrStartFxEnrich(tweetId)
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 2500)
  try {
    const endpoint = `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&lang=en&token=${syndicationToken(tweetId)}`
    const res = await fetch(endpoint, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: ac.signal,
    })
    if (!res.ok) return parseFxTwitterTweet(await fxPromise, tweetId, url)
    const data = await res.json() as any
    const parsed = parseSyndicationTweetPayload(data, tweetId, url)
    if (parsed === 'fallback_fx') {
      return parseFxTwitterTweet(await fxPromise, tweetId, url)
    }
    if (Array.isArray(parsed)) {
      // Wait briefly (500ms) for fast/cached FxTwitter responses so `/api/info`
      // stays snappy (~300-600ms). If uncached Grok translation takes ~2s, let
      // it finish in the background and patch `infoCache` in place so clicking
      // "Tweet Card (9:16)" gets reposts + translation immediately.
      let enrichTimer: ReturnType<typeof setTimeout> | null = null
      const fxTw = await Promise.race([
        fxPromise,
        new Promise<null>((resolve) => {
          enrichTimer = setTimeout(() => resolve(null), 500)
        }),
      ])
      if (enrichTimer) clearTimeout(enrichTimer)
      if (fxTw) {
        return parsed.map((v) => ({
          ...v,
          tweetCard: mergeFxEnrichmentIntoCard(v.tweetCard, fxTw),
        }))
      }
      if (cacheKey) {
        fxPromise.then((lateFx) => {
          if (!lateFx) return
          const current = infoCache.get(cacheKey)
          if (!current) return
          const updated = current.map((v) => ({
            ...v,
            tweetCard: mergeFxEnrichmentIntoCard(v.tweetCard, lateFx),
          }))
          infoCache.set(cacheKey, updated)
        }).catch(() => {})
      }
    }
    return parsed
  } catch {
    return parseFxTwitterTweet(await fxPromise, tweetId, url)
  } finally {
    clearTimeout(timer)
  }
}

function buildFormats(json: any, twitter: boolean): VideoInfo['formats'] {
  const seen = new Set<string>()
  const formats: VideoInfo['formats'] = []

  // Best quality — use 'b' for Twitter (pre-merged MP4s), broader fallback for others
  const bestFormat = twitter ? 'b' : 'bestvideo*+bestaudio/best'

  const minorOf = (f: any): number =>
    (typeof f.width === 'number' && f.width > 0 && typeof f.height === 'number' && f.height > 0)
      ? Math.min(f.width, f.height)
      : (f.height || 0)

  const videoFormats = (json.formats || [])
    .filter((f: any) => f.vcodec !== 'none' && f.height)
    // Minor-dimension desc, and within a rung put H.264 (avc1) first — the worker's
    // format_sort will download the H.264 copy when one exists, so the size
    // shown on the picker button should be the H.264 variant's size.
    .sort((a: any, b: any) => (minorOf(b) - minorOf(a))
      || ((b.height || 0) - (a.height || 0))
      || Number(String(b.vcodec || '').startsWith('avc')) - Number(String(a.vcodec || '').startsWith('avc')))

  for (const f of videoFormats) {
    const minor = minorOf(f)
    const label = displayHeight(minor)
    if (!seen.has(label) && minor >= 360) {
      seen.add(label)
      const fmtId = twitter
        ? `b[height<=${f.height}]`
        : `bestvideo[height<=${f.height}]+bestaudio/best[height<=${f.height}]`
      // HLS/DASH formats usually report filesize_approx (not filesize), so
      // fall back to it — otherwise the size never shows on the picker button.
      formats.push({ formatId: fmtId, label, ext: f.ext || 'mp4', filesize: f.filesize || f.filesize_approx || undefined })
    }
  }

  if (formats.length > 0) {
    // Top pill IS the best quality: tag it and use the resilient best-chain
    // (no height cap) so it never fails on a stale height. One taxonomy —
    // every pill is a resolution; no separate judgment-labeled pill.
    formats[0] = { ...formats[0], formatId: bestFormat, best: true }
  } else {
    // No parseable heights (rare) — fall back to a single generic pill.
    formats.push({ formatId: bestFormat, label: 'Best Quality', ext: 'mp4', filesize: undefined, best: true })
  }

  // X serves every height as a complete MP4 (the `https` http-* formats) from
  // video.twimg.com, which allows this site's origin and byte ranges and isn't
  // bound to the IP that resolved it. The phone can fetch that file itself,
  // skipping the server → phone hop across the ocean (~1 MiB/s from Pakistan,
  // against 3–4 MiB/s straight from the CDN). Attach the exact file each pill's
  // `b[...]` selector would have picked.
  if (twitter) {
    const progressive = (json.formats || [])
      .filter((f: any) => f.protocol === 'https' && f.height && isTrustedTwitterCdnUrl(f.url))
      .sort((a: any, b: any) => (minorOf(b) - minorOf(a)) || ((b.height || 0) - (a.height || 0)))
    for (const fmt of formats) {
      const match = fmt.best
        ? progressive[0]
        : progressive.find((f: any) => displayHeight(minorOf(f)) === fmt.label)
      if (match) fmt.directUrl = match.url
    }
  }

  if (!twitter) {
    formats.push({ formatId: 'ba', label: 'Audio Only', ext: 'webm', filesize: undefined })
  }

  return formats
}

function isChannelOrPlaylist(url: string): boolean {
  try {
    const u = new URL(url)
    const host = u.hostname.replace('www.', '')
    const p = u.pathname.toLowerCase()
    if (host === 'youtube.com' || host === 'youtu.be') {
      // Channel URLs: /@user, /c/name, /channel/id, /user/name
      if (p.startsWith('/@') || p.startsWith('/c/') || p.startsWith('/channel/') || p.startsWith('/user/')) return true
      // Pure playlist URL (not a video with list param)
      if (p === '/playlist') return true
    }
    return false
  } catch { return false }
}

// Bounded LRU metadata cache (fixes BUG-05 unbounded memory leak).
const INFO_CACHE_TTL_MS = 5 * 60 * 1000
const infoCache = new BoundedCache<VideoInfo[]>(500, INFO_CACHE_TTL_MS)

export function clearInfoCache(): void {
  infoCache.clear()
}

/**
 * Look up a canonicalized URL in `infoCache` before performing DNS resolution.
 * Only URLs that previously passed full SSRF + DNS checks ever enter `infoCache`.
 * Refreshes short-lived HMAC `streamToken`s on cached `directUrl` entries.
 */
export function getCachedVideoInfo(url: string): VideoInfo[] | undefined {
  const cached = infoCache.get(canonicalizeCacheUrl(url))
  return cached ? attachStreamTokens(cached) : undefined
}

/**
 * Await the background FxTwitter enrichment (exact reposts + outer & quoted
 * Grok English translations) for a cached X video and persist it in `infoCache`.
 */
export async function enrichCachedTwitterInfo(url: string): Promise<VideoInfo[] | undefined> {
  const cacheKey = canonicalizeCacheUrl(url)
  const cached = infoCache.get(cacheKey)
  if (!cached) return undefined
  if (cached.every((v) => !v.tweetCard || v.tweetCard.enriched)) {
    return attachStreamTokens(cached)
  }
  const tweetId = extractTweetId(url)
  if (!tweetId) return attachStreamTokens(cached)
  const fxTw = await getOrStartFxEnrich(tweetId)
  if (!fxTw) return attachStreamTokens(cached)
  const updated = cached.map((v) => ({
    ...v,
    tweetCard: mergeFxEnrichmentIntoCard(v.tweetCard, fxTw),
  }))
  infoCache.set(cacheKey, updated)
  return attachStreamTokens(updated)
}

function buildVideoInfo(json: any, twitter: boolean, fallbackUrl: string, index?: number): VideoInfo {
  // Prefer the handle (uploader_id) over the display name — it's what users
  // check to confirm they grabbed the right post. @ only prefixes real
  // handles; display names (which can contain spaces) pass through as-is.
  const handle = json.uploader_id
    ? (String(json.uploader_id).startsWith('@') ? String(json.uploader_id) : `@${json.uploader_id}`)
    : null
  const uploader = handle || json.uploader || json.channel || undefined
  return {
    id: json.id,
    title: json.title || `Video ${index ?? 1}`,
    thumbnail: json.thumbnail || '',
    duration: json.duration || 0,
    formats: buildFormats(json, twitter),
    url: json.webpage_url || json.url || fallbackUrl,
    playlistIndex: index,
    uploader,
    uploadDate: json.upload_date || undefined,
  }
}

export async function fetchVideoInfo(
  url: string,
  attempt = 0,
  referer?: string,
  overrideProxy?: string,
  triedFallbackProxy = false,
): Promise<VideoInfo[]> {
  if (isChannelOrPlaylist(url)) {
    throw new Error('Channel and playlist URLs are not supported. Please paste a link to a specific video.')
  }

  // Serve a fresh-enough cached result instantly (canonicalized to strip tracking params).
  const cacheKey = canonicalizeCacheUrl(url)
  const cached = infoCache.get(cacheKey)
  if (cached) {
    return attachStreamTokens(cached)
  }

  const twitter = isTwitterUrl(url)
  if (twitter && attempt === 0 && !overrideProxy) {
    const fast = await tryFastTwitterInfo(url, cacheKey)
    if (fast === 'no_video') {
      throw new PhotoFallbackSignal('No video could be found in this tweet.')
    }
    if (fast && fast.length > 0) {
      infoCache.set(cacheKey, fast)
      return attachStreamTokens(fast)
    }
  }
  const proxyA = proxyArgs(url)
  const proxy = overrideProxy ?? (proxyA.length ? proxyA[1] : undefined)

  return new Promise((resolve, reject) => {
    const jobId = `info-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    let settled = false

    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      try { cancel?.() } catch {}
      reject(new Error('Timed out fetching video info. Check the URL and try again.'))
    }, 30000)

    let cancel: (() => void) | null = null
    try {
      cancel = dispatchExtractInfo(
        { job_id: jobId, url, proxy, no_playlist: !twitter, referer },
        {
          onInfo: (info) => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            try {
              const entries: any[] = Array.isArray(info?.entries) ? info.entries.filter(Boolean) : [info]
              const videos = entries.map((e, i) =>
                buildVideoInfo(e, twitter, url, entries.length > 1 ? i + 1 : undefined))
              if (videos.length === 0) {
                reject(new Error('No videos found'))
                return
              }
              infoCache.set(cacheKey, videos)
              resolve(attachStreamTokens(videos))
            } catch (e: any) {
              console.error('[info] parse error:', e?.message)
              reject(new Error('Failed to parse video info'))
            }
          },
          onError: (message) => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            console.error('[info] extract failed (attempt ' + (attempt + 1) + '):', message.slice(0, 300))
            // Escalate once to the fallback proxy pool on upstream 429/bot-block
            if (!triedFallbackProxy && UPSTREAM_BLOCK_RE.test(message)) {
              const fb = pickFallbackProxy(proxy)
              if (fb) {
                console.log(`[info] upstream blocked — retrying via fallback proxy ${redactProxyUrl(fb)}`)
                fetchVideoInfo(url, attempt, referer, fb, true).then(resolve).catch(reject)
                return
              }
            }
            if (attempt < MAX_RETRIES && isRetryable(message)) {
              console.log(`[info] Retrying (${attempt + 2}/${MAX_RETRIES + 1})...`)
              setTimeout(() => {
                fetchVideoInfo(url, attempt + 1, referer, overrideProxy, triedFallbackProxy).then(resolve).catch(reject)
              }, RETRY_DELAY_MS * (attempt + 1))
              return
            }
            if (twitter && /no video could be found|there is no video/i.test(message)) {
              reject(new PhotoFallbackSignal('No video could be found in this tweet.'))
              return
            }
            reject(new Error(sanitizePublicError(message)))
          },
        },
      )
    } catch (err) {
      settled = true
      clearTimeout(timeout)
      reject(err)
    }
  })
}

const MAX_RETRIES = 1
const RETRY_DELAY_MS = 1200
const NON_RETRYABLE = [
  'login required',
  'private video',
  'not available',
  'requires authentication',
  'cookies',
  'no video could be found',
  'there is no video',
  'unsupported url',
  'does not exist',
  'unavailable',
  'withheld',
  'protected',
  'suspended',
  'age-restricted',
  '404',
  'exceeds',
  'live streams are not supported',
]

function isRetryable(stderr: string): boolean {
  const lower = stderr.toLowerCase()
  return !NON_RETRYABLE.some(s => lower.includes(s))
}

function extractError(stderr: string, code: number | null): string {
  const errorLine = stderr.split('\n').filter(l => l.includes('ERROR')).pop()
    || stderr.trim().split('\n').pop() || ''
  return errorLine.trim() || `Download failed (exit code ${code})`
}

// ffmpeg mutex — only one ffmpeg job runs at a time to avoid OOM on small droplet
const ffmpegQueue: Array<() => void> = []
let ffmpegRunning = false

// Read just stream-0 codec name. Used to detect VP9 / AV1 sources that
// iOS Photos refuses to import even when wrapped in MP4.
function probeVideoCodec(filePath: string): Promise<string> {
  return new Promise((resolve) => {
    const proc = spawn('ffprobe', [
      '-v', 'error',
      '-protocol_whitelist', 'file,pipe',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name',
      '-of', 'csv=p=0',
      filePath,
    ])
    let out = ''
    proc.stdout.on('data', (d: Buffer) => { out += d.toString() })
    proc.on('close', () => resolve(out.trim().toLowerCase()))
    proc.on('error', () => resolve(''))
  })
}

// If the downloaded video is anything other than H.264 / HEVC, re-encode
// to H.264 so iOS Photos accepts it. No pad / no subs — pure codec-only
// transcode. Mirrors webserver.ts on the desktop side; only matters when
// neither pad nor subs already ran (those paths produce H.264 via libx264).
//
// Twitter is a special case: even H.264 sources fail to import into iOS
// Photos because of non-square SAR + unusual stream profile. Force a
// re-encode for those URLs regardless of codec.
async function transcodeIfNotIosCompat(job: DownloadJob, onComplete: () => void): Promise<void> {
  const inputPath = job.filePath!

  function log(msg: string) {
    console.log('[transcode]', msg)
    notify(job, { type: 'log', message: msg })
  }

  const codec = await probeVideoCodec(inputPath)
  job.sourceCodec = codec // Stash so /api/progress can return it to the client
  const twitter = isTwitterUrl(job.url)
  if ((codec === 'h264' || codec === 'hevc') && !twitter) {
    log(`source codec=${codec} — iOS-compatible, skipping transcode`)
    onComplete()
    return
  }
  if (twitter) {
    log(`twitter source — forcing iOS-compat re-encode (setsar=1 + main profile)`)
  } else {
    log(`source codec=${codec || 'unknown'} — transcoding to H.264 for iOS Photos`)
  }

  await acquireFfmpegSlot()
  const finish = () => { releaseFfmpegSlot(); onComplete() }
  if (job.cancelled || !fs.existsSync(inputPath)) { finish(); return }

  const outputPath = inputPath.replace(/\.[^.]+$/, '_h264.mp4')
  const args = [
    '-protocol_whitelist', 'file,pipe',
    '-i', inputPath,
    // setsar=1 normalizes the pixel aspect ratio so iOS Photos doesn't
    // reject the file (Twitter ships SAR like 1:2 or 5:4 which iOS hates).
    '-vf', 'setsar=1',
    '-c:v', 'libx264', '-preset', 'superfast', '-crf', '22',
    '-tune', 'fastdecode',
    '-threads', '0',
    '-pix_fmt', 'yuv420p',
    '-profile:v', 'main', '-level', '4.0',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    '-y',
    '-progress', 'pipe:1',
    outputPath,
  ]
  log(`Command: ffmpeg ${args.join(' ')}`)

  job.status = 'converting'
  job.percent = 0
  notify(job, { type: 'converting', percent: 0 })

  const proc = spawn('ffmpeg', args)
  job.process = proc

  proc.stdout.on('data', (data: Buffer) => {
    const text = data.toString()
    const m = text.match(/out_time_ms=(\d+)/)
    if (m && job.duration && job.duration > 0) {
      const sec = parseInt(m[1]) / 1_000_000
      job.percent = Math.min(99, Math.round((sec / job.duration) * 100))
      notify(job, { type: 'converting', percent: job.percent })
    }
  })
  let stderrBuf = ''
  proc.stderr.on('data', (d: Buffer) => { stderrBuf += d.toString() })
  proc.on('error', (err) => {
    log(`ffmpeg spawn error: ${err.message}`)
    job.process = undefined
    finish()
  })
  proc.on('close', (code) => {
    job.process = undefined
    const outExists = fs.existsSync(outputPath)
    log(`ffmpeg exit ${code}, output exists: ${outExists}`)
    if (code === 0 && outExists) {
      try { fs.unlinkSync(inputPath) } catch {}
      job.filePath = outputPath
      job.fileName = path.basename(outputPath)
    } else {
      log(`STDERR: ${stderrBuf.slice(-500)}`)
      try { if (outExists) fs.unlinkSync(outputPath) } catch {}
    }
    finish()
  })
}

function acquireFfmpegSlot(): Promise<void> {
  return new Promise((resolve) => {
    const start = () => {
      ffmpegRunning = true
      resolve()
    }
    if (!ffmpegRunning) start()
    else ffmpegQueue.push(start)
  })
}

function releaseFfmpegSlot(): void {
  ffmpegRunning = false
  const next = ffmpegQueue.shift()
  if (next) next()
}

async function convertToVertical(job: DownloadJob, onComplete: () => void): Promise<void> {
  const inputPath = job.filePath!
  const outputPath = inputPath.replace(/\.[^.]+$/, '_vertical.mp4')

  function log(msg: string) {
    console.log('[ffmpeg]', msg)
    notify(job, { type: 'log', message: msg })
  }

  // Wait for ffmpeg slot so only one heavy operation runs at a time
  log('Waiting for ffmpeg slot...')
  await acquireFfmpegSlot()
  log('Got ffmpeg slot')

  // Wrap onComplete to release the slot
  const originalOnComplete = onComplete
  const finish = () => {
    releaseFfmpegSlot()
    originalOnComplete()
  }
  if (job.cancelled || !fs.existsSync(inputPath)) { finish(); return }

  log(`Input: ${inputPath}`)
  log(`File exists: ${fs.existsSync(inputPath)}`)

  const probe = spawn('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'csv=p=0', inputPath,
  ])
  let probeOut = ''
  let probeErr = ''
  probe.stdout.on('data', (d: Buffer) => { probeOut += d.toString() })
  probe.stderr.on('data', (d: Buffer) => { probeErr += d.toString() })
  probe.on('error', (err) => {
    log(`ffprobe spawn error: ${err.message}`)
    finish()
  })
  probe.on('close', (probeCode) => {
    log(`ffprobe exit code: ${probeCode}, stdout: "${probeOut.trim()}", stderr: "${probeErr.trim()}"`)

    const [wStr, hStr] = probeOut.trim().split(',')
    const w = parseInt(wStr) || 0
    const h = parseInt(hStr) || 0

    if (w === 0 || h === 0) {
      log(`Cannot detect dimensions (w=${w}, h=${h}), serving original`)
      finish()
      return
    }

    log(`Detected: ${w}x${h}, ratio: ${(w/h).toFixed(3)}`)

    if (w / h <= 9 / 16 + 0.01) {
      log(`Already vertical (ratio ${(w/h).toFixed(3)} <= 0.5725), skipping`)
      finish()
      return
    }

    // Scale down if wider than 720 to save memory, then pad to 9:16
    let outW = w
    let outH = h
    if (w > 720) {
      outW = 720
      outH = Math.ceil((h * 720 / w) / 2) * 2  // scale height proportionally, keep even
    }
    const padH = Math.ceil((outW * 16 / 9) / 2) * 2
    const yOffset = Math.floor((padH - outH) / 2)

    // Build filter: scale (if needed) + pad + force square pixels (setsar=1)
    // setsar=1 is critical — prevents Instagram showing grey due to non-square SAR
    let vf: string
    if (outW !== w) {
      vf = `scale=${outW}:${outH},pad=${outW}:${padH}:0:${yOffset}:black,setsar=1`
    } else {
      vf = `pad=${outW}:${padH}:0:${yOffset}:black,setsar=1`
    }

    log(`Converting: ${w}x${h} -> ${outW}x${padH}, yOffset=${yOffset}, filter="${vf}"`)
    log(`Output: ${outputPath}`)

    const ffmpegArgs = [
      '-protocol_whitelist', 'file,pipe',
      '-i', inputPath,
      '-vf', vf,
      // superfast preset — ~2x faster than veryfast on the tiny droplet, still
      // respects -profile:v main (unlike ultrafast which forces Constrained
      // Baseline → Instagram shows grey). -threads 0 uses all CPU cores,
      // -tune fastdecode trades a bit of compression for encode speed.
      '-c:v', 'libx264', '-preset', 'superfast', '-crf', '22',
      '-tune', 'fastdecode',
      '-threads', '0',
      '-pix_fmt', 'yuv420p',
      '-profile:v', 'main', '-level', '4.0',
      '-c:a', 'copy',
      '-movflags', '+faststart',
      '-y',
      '-progress', 'pipe:1',
      outputPath,
    ]
    log(`Command: ffmpeg ${ffmpegArgs.join(' ')}`)

    const proc = spawn('ffmpeg', ffmpegArgs)
    job.process = proc
    job.status = 'converting'
    job.percent = 0
    notify(job, { type: 'converting', percent: 0 })

    proc.stdout.on('data', (data: Buffer) => {
      const text = data.toString()
      const timeMatch = text.match(/out_time_ms=(\d+)/)
      if (timeMatch && job.duration && job.duration > 0) {
        const currentSec = parseInt(timeMatch[1]) / 1000000
        const pct = Math.min(99, Math.round((currentSec / job.duration) * 100))
        job.percent = pct
        notify(job, { type: 'converting', percent: pct })
      }
    })

    let stderrBuf = ''
    proc.stderr.on('data', (data: Buffer) => { stderrBuf += data.toString() })

    proc.on('error', (err) => {
      log(`ffmpeg spawn error: ${err.message}`)
      job.process = undefined
      finish()
    })

    proc.on('close', (code) => {
      job.process = undefined
      const outExists = fs.existsSync(outputPath)
      log(`ffmpeg exit code: ${code}, output exists: ${outExists}`)
      if (code !== 0) {
        log(`STDERR: ${stderrBuf.slice(-500)}`)
      }
      if (code === 0 && outExists) {
        try { fs.unlinkSync(inputPath) } catch {}
        job.filePath = outputPath
        job.fileName = path.basename(outputPath)
        finish()
      } else {
        try { if (outExists) fs.unlinkSync(outputPath) } catch {}
        finish()
      }
    })
  })
}

// Server-side Groq transcription is removed in public mode to avoid exposing
// API keys/quota. Subtitle burning is handled client-side (BYO .srt upload or
// local WebCodecs pipeline).
export function startDownload(id: string, url: string, formatId?: string, title?: string, thumbnail?: string, playlistIndex?: number, verticalPad?: boolean, duration?: number, _burnSubtitles?: boolean, instantMode?: boolean, referer?: string): DownloadJob {
  if (!isUuidV4(id)) {
    throw new Error('Invalid download job ID.')
  }
  // Enforce disk watermark budget BEFORE registering a new job (BUG-07).
  // Evicts delivered/finished jobs first; rejects with 503 if active jobs alone fill disk.
  if (!enforceDiskBudget()) {
    throw new ServerBusyError('Server storage is temporarily busy. Please try again in a moment.')
  }

  const job: DownloadJob = {
    id, url,
    title: title || 'Downloading...',
    thumbnail: thumbnail || '',
    status: 'downloading',
    percent: 0, speed: '', eta: '', totalSize: '',
    listeners: new Set(),
    createdAt: Date.now(),
    duration: duration || 0,
    logs: [],
  }
  downloads.set(id, job)

  const twitter = isTwitterUrl(url)
  const defaultFmt = twitter ? 'b' : 'bestvideo*+bestaudio/best'

  // Instant-feel status set the moment the job is created, before the warm
  // worker even wakes up. User sees "Contacting host.com..." within ~0ms.
  let hostname = ''
  try { hostname = new URL(url).hostname.replace(/^www\./, '') } catch {}
  job.speed = hostname ? `Contacting ${hostname}...` : 'Starting...'
  notify(job, { type: 'status', message: job.speed })

  // Same bypass list as proxyArgs() — YouTube/Twitter/Insta work better
  // from the droplet's raw IP than through WARP, which gets bot-flagged.
  const bypassHosts = [
    'twitter.com', 'x.com', 't.co',
    'instagram.com',
    'youtube.com', 'youtu.be', 'm.youtube.com',
    // See proxyArgs(): Pornhub's curl_cffi HLS download SIGABRTs through the
    // SOCKS5 WARP proxy but works direct from the droplet IP.
    'pornhub.com', 'phncdn.com',
  ]
  const proxyBypassed = !!hostname && bypassHosts.some(h => hostname === h || hostname.endsWith('.' + h))
  const proxy = process.env.PROXY_URL && !proxyBypassed ? process.env.PROXY_URL : undefined

  function attemptDownload(
    attempt: number,
    useFallbackFormat: boolean = false,
    overrideProxy?: string,
    triedFallbackProxy: boolean = false,
  ) {
    if (job.cancelled) return
    job.percent = 0
    job.eta = ''
    let lastError = ''
    const fallbackFmt = "bv*[vcodec~='^(avc|h264)']+ba/b[vcodec~='^(avc|h264)']/bv*+ba/b"
    const activeFormat = useFallbackFormat ? fallbackFmt : (formatId || defaultFmt)
    const activeProxy = overrideProxy ?? proxy

    job.debugInfo = {
      url,
      format: activeFormat,
      proxy: redactProxyUrl(activeProxy),
      cookies: false,
      attempts: attempt + 1,
    }
    console.log(`[downloads] job ${id} attempt ${attempt + 1}/${MAX_RETRIES + 1} → format="${activeFormat}" proxy=${redactProxyUrl(activeProxy)} host=${hostname}`)

    let lastProgressAt = Date.now()
    const STALL_TIMEOUT_MS = 90 * 1000
    let cancelFnLocal: (() => void) | null = null
    if (job.stallTimer) { clearInterval(job.stallTimer); job.stallTimer = undefined }
    const stallTimer = setInterval(() => {
      if (job.cancelled) {
        clearInterval(stallTimer)
        if (job.stallTimer === stallTimer) job.stallTimer = undefined
        return
      }
      if (Date.now() - lastProgressAt > STALL_TIMEOUT_MS && job.status === 'downloading') {
        clearInterval(stallTimer)
        if (job.stallTimer === stallTimer) job.stallTimer = undefined
        if (cancelFnLocal) {
          try { cancelFnLocal() } catch {}
        }
        job.status = 'error'
        job.finishedAt = Date.now()
        job.error = 'Download stalled (no progress for 90s). Please try again or pick a lower quality.'
        if (job.debugInfo) job.debugInfo.lastErrorAt = Date.now()
        console.error(`[downloads] job ${id} stalled after 90s host=${hostname} pct=${job.percent}%`)
        ipConcurrency.release(id)
        notify(job, { type: 'error', message: job.error })
        cleanupJobFiles(id)
      }
    }, 10_000)
    stallTimer.unref?.()
    job.stallTimer = stallTimer

    const audioOnly = formatId === 'ba'
      || formatId === 'bestaudio'
      || /^(?:bestaudio|ba)(?:\[|\b|$)/i.test(formatId || '')

    let cancelFn: () => void
    try {
      cancelFn = dispatchDownload(
        {
          job_id: id,
          url,
          format: activeFormat,
          outtmpl: path.join(TEMP_DIR, `${id}_%(title).80B.%(ext)s`),
          proxy: activeProxy,
          playlist_items: (!twitter || playlistIndex === undefined) ? undefined : playlistIndex,
          no_playlist: !twitter,
          audio_only: audioOnly,
          referer,
          max_filesize: MAX_FILESIZE_BYTES,
          max_duration: MAX_DURATION_SEC,
        },
        {
          onStatus: (message) => {
            job.speed = message
            notify(job, { type: 'status', message })
          },
          onProgress: (p) => {
            lastProgressAt = Date.now()
            job.percent = p.percent
            job.speed = formatSpeed(p.speed_bps)
            job.eta = formatEta(p.eta)
            job.totalSize = formatBytes(p.total_bytes)
            notify(job, {
              type: 'progress',
              percent: job.percent,
              totalSize: job.totalSize,
              speed: job.speed,
              eta: job.eta,
            })
          },
          onDone: (filepath) => {
            clearInterval(stallTimer)
            if (job.stallTimer === stallTimer) job.stallTimer = undefined
            if (job.cancelled) return
            job.cancel = undefined
            if (!filepath || !isContainedRegularFile(filepath, TEMP_DIR)) {
              job.status = 'error'
              job.finishedAt = Date.now()
              job.error = 'No file returned by extractor.'
              ipConcurrency.release(id)
              notify(job, { type: 'error', message: job.error })
              cleanupJobFiles(id)
              return
            }
            try {
              const sz = fs.statSync(filepath).size
              if (sz < 1024) {
                try { fs.unlinkSync(filepath) } catch {}
                job.status = 'error'
                job.finishedAt = Date.now()
                job.error = 'Upstream returned an empty or incomplete file. Please try again.'
                ipConcurrency.release(id)
                notify(job, { type: 'error', message: job.error })
                return
              }
            } catch {}
            job.filePath = filepath
            job.fileName = path.basename(filepath)

            const isVideo = !audioOnly

            const runDone = () => {
              ipConcurrency.release(id)
              if (job.cancelled) return
              job.status = 'done'
              job.percent = 100
              job.finishedAt = Date.now()
              analytics.recordEvent('download', {
                url,
                stage: 'download',
                detail: `${formatId || 'best'}${job.totalSize ? ` · ${job.totalSize}` : ''}${job.sourceCodec ? ` · ${job.sourceCodec}` : ''}`,
                ms: job.finishedAt - job.createdAt,
              })
              notify(job, { type: 'done', fileName: job.fileName! })
            }

            // Public mode defaults to device-side WebCodecs/WebGPU processing
            // (zero server CPU transcoding). Always probe sourceCodec so the
            // client knows whether an H.264/9:16 pass is needed.
            if (!ENABLE_SERVER_TRANSCODE || (instantMode && isVideo)) {
              if (isVideo) {
                probeVideoCodec(job.filePath!).then((codec) => {
                  job.sourceCodec = codec
                  runDone()
                })
              } else {
                runDone()
              }
              return
            }

            const runPost = () => {
              if (isVideo && !verticalPad) {
                transcodeIfNotIosCompat(job, runDone)
              } else {
                runDone()
              }
            }

            if (verticalPad && isVideo) {
              convertToVertical(job, runPost)
            } else {
              runPost()
            }
          },
          onError: (message, traceback) => {
            clearInterval(stallTimer)
            if (job.stallTimer === stallTimer) job.stallTimer = undefined
            if (job.cancelled) return
            job.cancel = undefined
            lastError = message
            job.traceback = traceback
            if (job.debugInfo) job.debugInfo.lastErrorAt = Date.now()
            console.error(`[downloads] job ${id} error (attempt ${attempt + 1}): ${message.slice(0, 300)}`)
            if (!triedFallbackProxy && UPSTREAM_BLOCK_RE.test(message)) {
              const fb = pickFallbackProxy(activeProxy)
              if (fb) {
                console.log(`[downloads] job ${id} upstream blocked — retrying via fallback proxy ${redactProxyUrl(fb)}`)
                job.speed = 'Retrying via alternate route...'
                notify(job, { type: 'status', message: job.speed })
                setTimeout(() => attemptDownload(attempt, useFallbackFormat, fb, true), 200)
                return
              }
            }
            if (!useFallbackFormat && /Requested format is not available/i.test(message)) {
              console.log(`[ytdlp-pool] Format "${activeFormat}" stale, retrying with H.264-preferred fallback`)
              job.speed = 'Format rotated, retrying...'
              notify(job, { type: 'status', message: job.speed })
              setTimeout(() => attemptDownload(attempt, true, overrideProxy, triedFallbackProxy), 200)
              return
            }
            if (attempt < MAX_RETRIES && isRetryable(message)) {
              const nextAttempt = attempt + 1
              console.log(`[ytdlp-pool] Retrying (${nextAttempt + 1}/${MAX_RETRIES + 1}): ${message.slice(0, 120)}`)
              notify(job, { type: 'retry', attempt: nextAttempt + 1, maxRetries: MAX_RETRIES + 1 })
              setTimeout(() => attemptDownload(nextAttempt, useFallbackFormat, overrideProxy, triedFallbackProxy), RETRY_DELAY_MS * (nextAttempt))
            } else {
              job.status = 'error'
              job.finishedAt = Date.now()
              job.error = sanitizePublicError(lastError || 'Download failed')
              ipConcurrency.release(id)
              analytics.recordEvent('error', {
                url,
                stage: 'download',
                errorReason: job.error,
                ms: job.finishedAt - job.createdAt,
              })
              notify(job, { type: 'error', message: job.error })
              cleanupJobFiles(id)
            }
          },
        },
      )
    } catch (err) {
      clearInterval(stallTimer)
      if (job.stallTimer === stallTimer) job.stallTimer = undefined
      ipConcurrency.release(id)
      downloads.delete(id)
      throw err
    }
    cancelFnLocal = cancelFn
    job.cancel = cancelFn
  }

  attemptDownload(0)
  return job
}

// Decimal units with a space ("17 MB", "1.3 GB") — matches the quality-pill
// sizes everywhere in the UI. True conversion (1000-based), not MiB relabeled.
function formatBytes(bytes: number): string {
  if (!bytes) return ''
  const units = ['B', 'KB', 'MB', 'GB']
  let v = bytes
  let i = 0
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++ }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`
}

function formatSpeed(bps: number): string {
  if (!bps) return ''
  return `${formatBytes(bps)}/s`
}

function formatEta(seconds: number): string {
  if (!seconds || seconds < 0) return ''
  const total = Math.round(seconds)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function cancelDownload(id: string) {
  const job = downloads.get(id)
  if (!job) return
  job.cancelled = true

  // 0. Clear stall & delivery timers so cancelling a queued or finished job never leaks intervals (BUG-01)
  if (job.stallTimer) {
    clearInterval(job.stallTimer)
    job.stallTimer = undefined
  }
  if (job.deleteTimer) {
    clearTimeout(job.deleteTimer)
    job.deleteTimer = undefined
  }

  // 1a. Ask the ytdlp pool to drop/kill this job's worker, if any
  if (job.cancel) {
    try { job.cancel() } catch {}
    job.cancel = undefined
  }
  // 1b. Kill any active child process (ffmpeg, etc.) — yt-dlp runs in the pool
  if (job.process) {
    try { job.process.kill('SIGKILL') } catch {}
    job.process = undefined
  }

  // 2. Delete the output video file + ALL fragments (.fNNN/.part/.temp.*)
  //    for this job. A cancelled 4K download leaves big fragments behind.
  if (job.filePath && fs.existsSync(job.filePath)) {
    try { fs.unlinkSync(job.filePath) } catch {}
  }
  cleanupJobFiles(id)

  // 3. Mark cancelled + notify listeners (so polling clients get the signal)
  job.status = 'error'
  job.error = 'Cancelled'
  job.srt = undefined
  notify(job, { type: 'error', message: 'Cancelled' })

  // 4. Remove from the downloads Map and release per-IP concurrency slot
  ipConcurrency.release(id)
  downloads.delete(id)
  console.log(`[cancel] Killed job ${id} + deleted file`)
}
