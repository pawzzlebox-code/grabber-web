'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import {
  ClipboardPaste, Download, Loader, AlertCircle,
  X, Settings, RefreshCw, Bug, Share, Clock, Smartphone, Sliders, Sparkles, Activity,
  RectangleVertical, RotateCcw
} from 'lucide-react'
import { isWebCodecsSupported } from '@/lib/webcodecs-support'
import { isIosPhotosCompatibleMp4 } from '@/lib/ios-mp4-check'
import { runWorker, runGifWorker } from '@/lib/webcodecs-client'
import type { TweetCardMeta } from '@/lib/twitter-fast'
import type { TweetCardRenderOptions } from '@/lib/tweet-card-renderer'
import UploadPanel from './UploadPanel'
import PhotoCard, { type PhotoCardJob, type PhotoFile, type PhotoItem } from './PhotoCard'
import TurnstileGate from './TurnstileGate'
import BugReportModal from './BugReportModal'
import {
  ensureTurnstileSession,
  observeTurnstileResponse,
  releaseTurnstileAttempt,
  resetTurnstileSession,
} from '@/lib/turnstile-client'
import { noiseTile } from '@/lib/scan-noise'
import { extractLoadedBuildChunk, hasNewerStandaloneBuild } from '@/lib/pwa-update'

interface VideoInfo {
  id: string
  title: string
  thumbnail: string
  duration: number
  // directUrl: X only — the complete MP4 on the CDN, fetchable straight from
  // the browser (see startDirectDownload).
  formats: {
    formatId: string
    label: string
    ext: string
    filesize?: number | null
    best?: boolean
    directUrl?: string
    streamToken?: string
  }[]
  url: string
  playlistIndex?: number
  uploader?: string
  uploadDate?: string // YYYYMMDD
  tweetCard?: TweetCardMeta
  isGif?: boolean
}

interface DownloadJob {
  id: string
  // Stable React key so swapping an optimistic `pending-*` id to the real
  // server UUID never unmounts or flashes the card.
  clientKey?: string
  title: string
  thumbnail: string
  status: 'downloading' | 'converting' | 'subtitling' | 'done' | 'error'
  percent: number
  speed: string
  eta: string
  totalSize: string
  fileName?: string
  error?: string
  url: string
  formatLabel: string
  // Set when the file is too big for in-memory share-to-Photos and the
  // user should be offered a direct-download-to-Files button instead.
  directOnly?: boolean
  // The phone is fetching the file straight from the source's CDN; there is
  // no server-side job, so nothing to poll, cancel or re-fetch on the server.
  direct?: boolean
  // When the job was started here — orders video and photo cards in one list.
  startedAt?: number
  // Share of the "Downloading" bar given to the phone pulling the file from
  // the server. The server's download and that transfer show as one 0–100%
  // run when nothing happens between them; 0 keeps them as separate steps.
  xferShare?: number
  // X/Twitter card metadata for 1-tap 9:16 Tweet Card rendering.
  tweetCard?: TweetCardMeta
  // True when fileCache currently holds the rendered 9:16 Tweet Card MP4.
  tweetCardActive?: boolean
  // True when the source X media is an animated_gif.
  isGif?: boolean
  // True when fileCache currently holds a real animated .gif (image/gif).
  gifActive?: boolean
}

// Persist public user preferences in localStorage.
// autoDetect defaults to false so first-time visitors are never hit with an
// unsolicited clipboard permission prompt (BUG-15).
const defaultSettings = { autoDetect: false, autoBest: true, verticalPad: false, autoTweetCard: false, tweetCardStats: true, translateTweetCard: true, expandTweetText: true }

// Above this size we never buffer the file into a JS Blob (for navigator.share
// / WebCodecs). Holding a few hundred MB in a tab OOM-crashes the renderer —
// iOS Safari dies near ~250MB, and even desktop tabs crash on multi-GB files
// (a 26-min 7Mbps video is ~1.3GB). Large files stream straight to disk via an
// <a download> instead, which uses ~no memory.
const MAX_INMEMORY_BYTES = 450 * 1024 * 1024 // 450 MB

function loadSettings() {
  if (typeof window === 'undefined') return defaultSettings
  try {
    const s = localStorage.getItem('grabber-settings')
    if (!s) return defaultSettings
    const saved = JSON.parse(s)
    return {
      autoDetect: typeof saved.autoDetect === 'boolean' ? saved.autoDetect : defaultSettings.autoDetect,
      autoBest: typeof saved.autoBest === 'boolean' ? saved.autoBest : defaultSettings.autoBest,
      verticalPad: typeof saved.verticalPad === 'boolean' ? saved.verticalPad : defaultSettings.verticalPad,
      autoTweetCard: typeof saved.autoTweetCard === 'boolean' ? saved.autoTweetCard : defaultSettings.autoTweetCard,
      tweetCardStats: typeof saved.tweetCardStats === 'boolean' ? saved.tweetCardStats : defaultSettings.tweetCardStats,
      translateTweetCard: typeof saved.translateTweetCard === 'boolean' ? saved.translateTweetCard : defaultSettings.translateTweetCard,
      expandTweetText: typeof saved.expandTweetText === 'boolean' ? saved.expandTweetText : defaultSettings.expandTweetText,
    }
  } catch { return defaultSettings }
}

const SUPPORT_URL = (process.env.NEXT_PUBLIC_SUPPORT_URL || '').trim()
const DESKTOP_URL = (process.env.NEXT_PUBLIC_DESKTOP_URL || '').trim()
const DMCA_EMAIL = (process.env.NEXT_PUBLIC_DMCA_EMAIL || '').trim()

function saveSettings(s: typeof defaultSettings) {
  if (typeof window !== 'undefined') localStorage.setItem('grabber-settings', JSON.stringify(s))
}

interface RecentLink {
  url: string
  title: string
  platform?: string
  at: number
}

const RECENT_STORAGE_KEY = 'grabber-recent-links'
const MAX_RECENT_LINKS = 5

function loadRecentLinks(): RecentLink[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((x: any) => x && typeof x.url === 'string' && typeof x.title === 'string')
      .slice(0, MAX_RECENT_LINKS)
  } catch { return [] }
}

function saveRecentLinks(items: RecentLink[]) {
  if (typeof window === 'undefined') return
  try { localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_RECENT_LINKS))) } catch {}
}

function detectPlatformBadge(rawUrl: string): { label: string; bg: string } | null {
  const s = rawUrl.trim()
  if (!s) return null
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`)
    const h = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '')
    if (h === 'youtu.be' || h.endsWith('youtube.com')) return { label: 'YT', bg: '#b8252a' }
    if (h === 'x.com' || h.endsWith('.x.com') || h === 'twitter.com' || h.endsWith('.twitter.com') || h === 't.co') return { label: 'X', bg: '#14171a' }
    if (h === 'instagram.com' || h.endsWith('.instagram.com')) return { label: 'IG', bg: '#a82c6f' }
    if (h === 'tiktok.com' || h.endsWith('.tiktok.com')) return { label: 'TT', bg: '#161b22' }
    if (h === 'reddit.com' || h.endsWith('.reddit.com') || h === 'redd.it') return { label: 'RD', bg: '#c84214' }
    if (h === 'facebook.com' || h.endsWith('.facebook.com') || h === 'fb.watch') return { label: 'FB', bg: '#1f5aa8' }
    if (h === 'twitch.tv' || h.endsWith('.twitch.tv')) return { label: 'TW', bg: '#6441a5' }
    if (h === 'vimeo.com' || h.endsWith('.vimeo.com')) return { label: 'VM', bg: '#1986b5' }
    if (h === 'soundcloud.com' || h.endsWith('.soundcloud.com')) return { label: 'SC', bg: '#c95610' }
    if (/\.(jpe?g|png|webp|gif|heic|avif)$/i.test(u.pathname)) return { label: 'IMG', bg: '#2f6cb8' }
    if (/\.(m3u8|mp4|webm|mov|mpd|ts)$/i.test(u.pathname)) return { label: 'MEDIA', bg: '#2f6cb8' }
  } catch {}
  return null
}

interface SystemStatusPayload {
  overall: 'online' | 'busy' | 'degraded' | 'maintenance' | 'offline'
  label: string
  maintenanceMessage?: string
  services: {
    downloads: 'operational' | 'busy' | 'degraded' | 'maintenance' | 'offline'
    photos: 'operational' | 'busy' | 'degraded' | 'maintenance' | 'offline'
    youtube: 'operational' | 'busy' | 'degraded' | 'maintenance' | 'offline'
    x: 'operational' | 'busy' | 'degraded' | 'maintenance' | 'offline'
    instagram: 'operational' | 'busy' | 'degraded' | 'maintenance' | 'offline'
    tiktok: 'operational' | 'busy' | 'degraded' | 'maintenance' | 'offline'
  }
  checkedAt: number
}

function isVideoUrl(text: string): boolean {
  if (!text || text.length > 500) return false
  try {
    const url = new URL(text.trim())
    const host = url.hostname.replace('www.', '')
    const videoHosts = [
      'youtube.com', 'youtu.be', 'vimeo.com', 'dailymotion.com',
      'tiktok.com', 'instagram.com', 'twitter.com', 'x.com',
      'facebook.com', 'fb.watch', 'twitch.tv', 'reddit.com',
      'bilibili.com', 'nicovideo.jp', 'soundcloud.com',
    ]
    return videoHosts.some(h => host.includes(h)) || url.pathname.includes('watch') || url.pathname.includes('video')
  } catch { return false }
}

// Format a bytes-per-second rate like "10.2 MB/s" / "850 KB/s".
function formatSpeed(bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec < 0) return ''
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`
}

// Seconds → "0:42" / "12:05", for transfer ETAs.
function formatEta(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return ''
  const s = Math.ceil(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

// instagram.com/p/<code>, also the instagram.com/<user>/p/<code> form.
function isInstagramPostUrl(url: string): boolean {
  return /^https?:\/\/(?:www\.|m\.)?instagram\.com\/(?:[^/?#]+\/)?p\/[\w-]+/i.test(url)
}

// A link straight to an image file. yt-dlp's generic extractor "succeeds" on
// these with no formats at all, so they'd show as a broken video card;
// gallery-dl's directlink extractor saves them properly.
function isImageLink(url: string): boolean {
  try { return /\.(jpe?g|png|webp|gif|heic|avif)$/i.test(new URL(url).pathname) } catch { return false }
}

// yt-dlp's wordings for "this post has no video" — see fetchInfo.
const NO_VIDEO_HERE = /no video could be found|there is no video|unsupported url|url is not supported/i

function isTwitterUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '')
    return h === 'twitter.com' || h === 'x.com' || h === 't.co'
  } catch { return false }
}

class DirectTooBigError extends Error {}

// X's CDN answers 403 to any request whose Referer is another site (hotlink
// protection) but serves the same request with no Referer at all — and CORS
// only needs the Origin header, which is sent regardless. Verified with curl:
// Referer downloadanyvideo.click → 403, none → 206.
const NO_REFERRER: ReferrerPolicy = 'no-referrer'

const DIRECT_TTFB_TIMEOUT_MS = 2000
const DIRECT_SPEED_WINDOW_MS = 2500
const DIRECT_MIN_SPEED_BPS = 280 * 1024 // 280 KB/s sustained floor
const DIRECT_READ_STALL_MS = 6000
const STREAM_READ_STALL_MS = 15000

async function fetchMediaAttempt(
  targetUrl: string,
  outerSignal: AbortSignal,
  onProgress: (received: number, total: number, bytesPerSec: number) => void,
  enableWatchdog: boolean,
  isSameOriginStream: boolean,
): Promise<Blob> {
  if (outerSignal.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }

  const attemptAc = new AbortController()
  let watchdogReason: string | null = null
  const onOuterAbort = () => attemptAc.abort()
  outerSignal.addEventListener('abort', onOuterAbort, { once: true })

  let ttfbTimer: ReturnType<typeof setTimeout> | null = null
  let watchTimer: ReturnType<typeof setInterval> | null = null

  if (enableWatchdog) {
    ttfbTimer = setTimeout(() => {
      watchdogReason = 'ttfb-timeout'
      attemptAc.abort()
    }, DIRECT_TTFB_TIMEOUT_MS)
  }

  try {
    const r = await fetch(targetUrl, {
      signal: attemptAc.signal,
      // Keep default 'same-origin' so cross-origin CDN sends no credentials
      // while same-origin /api/stream fallback includes session cookies cleanly.
      credentials: 'same-origin',
      ...(isSameOriginStream ? { cache: 'no-store' as RequestCache } : { referrerPolicy: NO_REFERRER }),
    })
    if (ttfbTimer) {
      clearTimeout(ttfbTimer)
      ttfbTimer = null
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`)

    const total = parseInt(r.headers.get('content-length') || '0', 10)
    if (total > MAX_INMEMORY_BYTES) {
      try { await r.body?.cancel() } catch {}
      throw new DirectTooBigError(`${total} bytes`)
    }
    if (!r.body) {
      return await r.blob()
    }

    const chunks: BlobPart[] = []
    const reader = r.body.getReader()
    const t0 = performance.now()
    let lastChunkAt = t0
    let received = 0
    let lastUi = 0
    const samples: Array<{ t: number; bytes: number }> = [{ t: t0, bytes: 0 }]
    const stallLimitMs = enableWatchdog ? DIRECT_READ_STALL_MS : STREAM_READ_STALL_MS

    watchTimer = setInterval(() => {
      const now = performance.now()
      if (now - lastChunkAt >= stallLimitMs) {
        watchdogReason = 'read-stall'
        attemptAc.abort()
        return
      }
      if (!enableWatchdog) return

      const cutoff = now - DIRECT_SPEED_WINDOW_MS
      while (samples.length > 1 && samples[1].t <= cutoff) {
        samples.shift()
      }
      if (now - t0 >= DIRECT_SPEED_WINDOW_MS) {
        const anchor = samples[0]
        const winSec = (now - anchor.t) / 1000
        const winBps = winSec > 0 ? (received - anchor.bytes) / winSec : 0
        const remaining = total > 0 ? total - received : Infinity
        if (remaining > 256 * 1024 && winBps < DIRECT_MIN_SPEED_BPS) {
          watchdogReason = `low-speed (${Math.round(winBps / 1024)} KB/s)`
          attemptAc.abort()
        }
      }
    }, 250)

    const report = (force = false) => {
      const now = performance.now()
      if (!force && now - lastUi < 200) return
      lastUi = now
      const elapsedSec = Math.max(0.05, (now - t0) / 1000)
      onProgress(received, total, received / elapsedSec)
    }

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const now = performance.now()
      lastChunkAt = now
      chunks.push(value)
      received += value.length
      if (enableWatchdog) {
        samples.push({ t: now, bytes: received })
      }
      if (received > MAX_INMEMORY_BYTES) {
        try { await reader.cancel() } catch {}
        throw new DirectTooBigError(`${received} bytes`)
      }
      report()
    }

    report(true)
    return new Blob(chunks, { type: 'video/mp4' })
  } catch (err) {
    if (watchdogReason && !outerSignal.aborted) {
      throw new Error(`Direct CDN watchdog triggered: ${watchdogReason}`)
    }
    throw err
  } finally {
    if (ttfbTimer) clearTimeout(ttfbTimer)
    if (watchTimer) clearInterval(watchTimer)
    outerSignal.removeEventListener('abort', onOuterAbort)
  }
}

async function fetchInPieces(
  url: string,
  signal: AbortSignal,
  onProgress: (received: number, total: number, bytesPerSec: number) => void,
  streamToken?: string,
): Promise<Blob> {
  try {
    return await fetchMediaAttempt(url, signal, onProgress, Boolean(streamToken), false)
  } catch (err) {
    if (signal.aborted || err instanceof DirectTooBigError || !streamToken) {
      throw err
    }
    // Direct CDN was throttled (ISP IPv4 SNI shaper / dropped IPv6 SYN) or stalled:
    // switch seamlessly to zero-disk HMAC-authenticated /api/stream proxy.
    onProgress(0, 0, 0)
    const proxyUrl = `/api/stream?url=${encodeURIComponent(url)}&token=${encodeURIComponent(streamToken)}&inline=1`
    return await fetchMediaAttempt(proxyUrl, signal, onProgress, false, true)
  }
}

function formatDuration(s: number): string {
  const m = Math.floor(s / 60)
  const sec = Math.floor(s % 60)
  if (m >= 60) {
    const h = Math.floor(m / 60)
    return `${h}:${String(m % 60).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
  }
  return `${m}:${String(sec).padStart(2, '0')}`
}

// Compact byte size for the format-picker buttons, e.g. "402 MB" / "1.3 GB".
// True decimal conversion (1000-based) so "MB" means MB — matches the
// server's formatBytes used in the download cards.
function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  return `${Math.round(bytes / 1e6)} MB`
}

// Fire a short device vibration (download start / done). Works on Android +
// desktop with a vibration motor; iOS Safari doesn't support the Vibration
// API, so it's a harmless no-op there.
function detectShortDevice(): string {
  if (typeof navigator === 'undefined') return 'Unknown'
  const ua = navigator.userAgent
  if (/iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    return /CriOS/.test(ua) ? 'iOS Chrome' : 'iOS Safari'
  }
  if (/Android/.test(ua)) return 'Android'
  if (/Mac/.test(ua)) return 'macOS'
  if (/Windows/.test(ua)) return 'Windows'
  if (/Linux/.test(ua)) return 'Linux'
  return 'Browser'
}

// Fire-and-forget zero-PII client telemetry so /admin sees direct CDN downloads
// and silent client-side errors (WebCodecs / iOS Share) even without bug reports.
function sendClientTelemetry(
  stage: 'direct' | 'webcodecs' | 'share',
  ok: boolean,
  url?: string,
  detail?: string,
  ms?: number,
) {
  try {
    fetch('/api/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stage, ok, url, detail, ms, device: detectShortDevice() }),
      keepalive: true,
    }).catch(() => {})
  } catch {}
}

function haptic(pattern: number | number[]) {
  try {
    if (typeof navigator === 'undefined') return
    if (!(navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } }).userActivation?.hasBeenActive) {
      return
    }
    navigator.vibrate?.(pattern)
  } catch {}
}

// iOS/iPadOS detection — "Save to Photos" is iOS vocabulary; other platforms
// get a neutral "Share". (iPadOS 13+ masquerades as Mac, hence the touch check.)
function isIOS(): boolean {
  if (typeof navigator === 'undefined') return false
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

function isMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  return isIOS() || /Android/i.test(navigator.userAgent)
}

function canMobileShareFiles(): boolean {
  if (!isMobileDevice()) return false
  try {
    const testFile = new File([''], 'test.mp4', { type: 'video/mp4' })
    return !!navigator.canShare && navigator.canShare({ files: [testFile] })
  } catch {
    return false
  }
}

// yt-dlp upload_date (YYYYMMDD) → "Mar 12, 2026". Empty string on bad input.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function formatUploadDate(d?: string): string {
  if (!d || !/^\d{8}$/.test(d)) return ''
  const m = parseInt(d.slice(4, 6), 10)
  if (m < 1 || m > 12) return ''
  return `${MONTHS[m - 1]} ${parseInt(d.slice(6, 8), 10)}, ${d.slice(0, 4)}`
}

// ── Progressive-scan banner ────────────────────────────────────────────────
// A download card's thumbnail doubles as its progress bar: the picture arrives
// row by row over static while downloading, gets a colour pass while
// converting, is wiped toward the phone while preparing, and locks in with a
// CRT flash once ready. Styles live in globals.css under .scan-*.

type ScanMode = 'tuning' | 'download' | 'convert' | 'prepare' | 'ready' | 'error'

// The low-res canvases are what give the pixel look; the full-res thumbnail
// only takes over in the ready state.
const SCAN_W = 96
const SCAN_H = 54

// Colour bars stand in until the thumbnail loads, and for good when a site
// gives none.
function drawTestBars(ctx: CanvasRenderingContext2D) {
  const top = ['#c0c0c0', '#c0c000', '#00c0c0', '#00c000', '#c000c0', '#c00000', '#0000c0']
  const low = ['#0000c0', '#131313', '#c000c0', '#131313', '#00c0c0', '#131313', '#c0c0c0']
  const bw = SCAN_W / top.length
  const split = Math.round(SCAN_H * 0.72)
  top.forEach((c, i) => { ctx.fillStyle = c; ctx.fillRect(Math.floor(i * bw), 0, Math.ceil(bw), split) })
  low.forEach((c, i) => { ctx.fillStyle = c; ctx.fillRect(Math.floor(i * bw), split, Math.ceil(bw), SCAN_H - split) })
}

function ScanBanner({ thumbnail, mode, pct, chip, className = '' }: {
  thumbnail?: string
  mode: ScanMode
  /** 0–100; 0 or less plays the indeterminate version of the mode. */
  pct: number
  chip: string
  className?: string
}) {
  const colorRef = useRef<HTMLCanvasElement>(null)
  const grayRef = useRef<HTMLCanvasElement>(null)
  const [loaded, setLoaded] = useState(false)
  const [noise, setNoise] = useState('')

  useEffect(() => { setNoise(noiseTile()) }, [])

  // Drawing a cross-origin image taints the canvas, which only blocks reading
  // pixels back — nothing here does, so no CORS is needed from thumbnail hosts.
  useEffect(() => {
    const canvases = [colorRef.current, grayRef.current].filter((c): c is HTMLCanvasElement => !!c)
    const paint = (img?: HTMLImageElement) => {
      for (const cv of canvases) {
        const ctx = cv.getContext('2d')
        if (!ctx) continue
        if (!img) { drawTestBars(ctx); continue }
        // Centre-crop to 16:9 so tall or square thumbnails still fill the banner.
        const sw = img.naturalWidth, sh = img.naturalHeight
        const cw = Math.min(sw, (sh * 16) / 9), ch = (cw * 9) / 16
        ctx.drawImage(img, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, SCAN_W, SCAN_H)
      }
    }
    paint()
    setLoaded(false)
    if (!thumbnail) return
    let alive = true
    const img = new Image()
    img.onload = () => { if (alive) { paint(img); setLoaded(true) } }
    img.src = thumbnail
    return () => { alive = false }
  }, [thumbnail])

  const det = pct > 0
  // Quantise to whole canvas rows/columns so the reveal steps like a scan
  // instead of sliding.
  const clamped = Math.min(100, pct)
  const rowP = det ? (Math.floor((clamped / 100) * SCAN_H) / SCAN_H) * 100 : 0
  const colP = det ? (Math.floor((clamped / 100) * SCAN_W) / SCAN_W) * 100 : 0

  const showColor = mode === 'download' ? det : mode !== 'tuning'
  const colorClip = mode === 'download' || (mode === 'convert' && det)
    ? { clipPath: `inset(0 0 ${100 - rowP}% 0)` }
    : undefined
  const colorAnim = mode === 'convert' && !det ? ' scan-sweep-y' : mode === 'error' ? ' scan-glitch' : ''

  return (
    <div className={`scan-banner ${className}`} data-mode={mode} aria-hidden>
      <div className="scan-layer scan-noise" style={noise ? { backgroundImage: `url(${noise})` } : undefined} />
      <canvas ref={grayRef} width={SCAN_W} height={SCAN_H} className="scan-layer scan-gray" hidden={mode !== 'convert'} />
      {mode === 'convert' && <div className="scan-layer scan-dither" />}
      <canvas ref={colorRef} width={SCAN_W} height={SCAN_H} className={`scan-layer${colorAnim}`} style={colorClip} hidden={!showColor} />
      {(mode === 'tuning' || (mode === 'download' && !det)) && <div className="scan-roll" />}
      {mode === 'download' && det && rowP < 100 && <div className="scan-hline" style={{ top: `${rowP}%` }} />}
      {mode === 'convert' && (det
        ? <div className="scan-hline scan-accent" style={{ top: `${rowP}%` }} />
        : <div className="scan-hline scan-accent scan-line-y" />)}
      {mode === 'prepare' && (det ? (
        <>
          <div className="scan-layer scan-tint" style={{ clipPath: `inset(0 ${100 - colP}% 0 0)` }} />
          <div className="scan-vline" style={{ left: `${colP}%` }} />
        </>
      ) : (
        <>
          <div className="scan-layer scan-tint scan-sweep-x" />
          <div className="scan-vline scan-line-x" />
        </>
      ))}
      {mode === 'error' && <div className="scan-layer scan-tint scan-bad" />}
      {mode === 'ready' && loaded && thumbnail && <img src={thumbnail} alt="" className="scan-layer scan-hires" />}
      {mode === 'ready' && <div className="scan-layer scan-flash" />}
      <span className={`scan-chip${mode === 'ready' ? ' scan-ok' : mode === 'error' ? ' scan-bad' : ''}`}>{chip}</span>
    </div>
  )
}

// "042%" — fixed width, so the chip doesn't twitch as the number climbs.
const scanPct = (n: number) => `${String(Math.round(Math.min(100, Math.max(0, n)))).padStart(3, '0')}%`
// "Encode 042%", or "Encode…" before there's a number to show.
const scanChip = (label: string, n: number) => (n > 0 ? `${label} ${scanPct(n)}` : `${label}…`)

// A link straight to a media file, rather than a page a site extractor knows
// how to read. These need the referring page's headers to fetch server-side,
// so the UI offers a Referer field when it sees one.
function isDirectMediaUrl(raw: string): boolean {
  const value = raw.trim()
  if (!/^https?:\/\//i.test(value)) return false
  try {
    const path = new URL(value).pathname.toLowerCase()
    return /\.(m3u8|mpd|mp4|mkv|webm|mov|m4v|ts|flv)$/.test(path) || path.includes('/m3u8')
  } catch {
    return false
  }
}

// 5×7 bitmap glyphs for the hero wordmark — drawn on canvas so the pixels
// stay hard-edged at any DPR (a webfont would anti-alias).
const WORDMARK_GLYPHS: Record<string, string[]> = {
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
}

// GRABBER wordmark in the console-logo style: two-tone blue pixel letters
// with a hard dark shadow, followed by three red/yellow/green slashes.
// Rendered as a pure SSR inline <svg> with fixed dimensions (295×45) so it
// paints on byte 0 with zero JS delay and zero Cumulative Layout Shift (CLS).
const WORDMARK_PATHS = (() => {
  const word = 'GRABBER'
  const gap = 1
  const shadow = 1
  const wordCols = word.length * (5 + gap) - gap
  const slashCols = 3 * 3 + 6
  const cols = wordCols + 2 + slashCols + shadow
  const rows = 7 + shadow + 1

  const rect = (x: number, y: number, w = 1, h = 1) => `M${x} ${y}h${w}v${h}h-${w}z`
  const shadowParts: string[] = []
  const topBlueParts: string[] = []
  const botBlueParts: string[] = []
  const slashParts: [string[], string[], string[]] = [[], [], []]

  let x0 = 0
  for (const ch of word) {
    const glyph = WORDMARK_GLYPHS[ch]
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 5; c++) {
        if (glyph[r][c] === '1') {
          shadowParts.push(rect(x0 + c + shadow, r + shadow))
          ;(r < 4 ? topBlueParts : botBlueParts).push(rect(x0 + c, r))
        }
      }
    }
    x0 += 5 + gap
  }

  const slashOrigin = wordCols + 2
  for (let i = 0; i < 3; i++) {
    for (let r = 0; r < 7; r++) {
      const sx = slashOrigin + i * 3 + (6 - r)
      shadowParts.push(rect(sx + shadow, r + shadow, 2, 1))
      slashParts[i].push(rect(sx, r, 2, 1))
    }
  }

  return {
    cols,
    rows,
    width: cols * 5,
    height: rows * 5,
    shadow: shadowParts.join(''),
    topBlue: topBlueParts.join(''),
    botBlue: botBlueParts.join(''),
    slashes: [slashParts[0].join(''), slashParts[1].join(''), slashParts[2].join('')] as const,
  }
})()

function PixelWordmark() {
  return (
    <svg
      width={WORDMARK_PATHS.width}
      height={WORDMARK_PATHS.height}
      viewBox={`0 0 ${WORDMARK_PATHS.cols} ${WORDMARK_PATHS.rows}`}
      shapeRendering="crispEdges"
      className="mx-auto block max-w-full h-auto"
      role="img"
      aria-label="Grabber"
    >
      <path d={WORDMARK_PATHS.shadow} fill="#22262e" />
      <path d={WORDMARK_PATHS.topBlue} fill="#7fc4f2" />
      <path d={WORDMARK_PATHS.botBlue} fill="#4c8fd9" />
      <path d={WORDMARK_PATHS.slashes[0]} fill="#d94f5c" />
      <path d={WORDMARK_PATHS.slashes[1]} fill="#e0bd4a" />
      <path d={WORDMARK_PATHS.slashes[2]} fill="#4fc455" />
    </svg>
  )
}

export default function GrabberApp() {
  const [url, setUrl] = useState('')
  // Optional Referer for direct media links (.m3u8/.mp4 pasted straight in).
  // Those CDNs usually check the referring page's headers, which a browser
  // sends for free but a server-side fetch has to be told.
  const [referer, setReferer] = useState('')
  const [videos, setVideos] = useState<VideoInfo[]>([])
  // Videos whose download has been handed to the server. Their result card is
  // hidden from then on — the download card's banner already shows the same
  // thumbnail, so keeping both just doubles the picture.
  const [queuedVideoIds, setQueuedVideoIds] = useState<Set<string>>(() => new Set())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [downloads, setDownloads] = useState<DownloadJob[]>([])
  const [settings, setSettings] = useState(defaultSettings)
  const [showSettings, setShowSettings] = useState(false)
  const [bugModal, setBugModal] = useState<{ kind?: 'bug' | 'feature'; url?: string; error?: string } | null>(null)
  const [showIosInstallTip, setShowIosInstallTip] = useState(false)
  const [showShortcutModal, setShowShortcutModal] = useState(false)
  const [showStatusModal, setShowStatusModal] = useState(false)
  const [sysStatus, setSysStatus] = useState<SystemStatusPayload | null>(null)
  const [statusLoading, setStatusLoading] = useState(false)
  const [activeTab, setActiveTab] = useState<'download' | 'editor'>('download')
  const [recentLinks, setRecentLinks] = useState<RecentLink[]>([])
  const urlParamHandled = useRef(false)
  const [selectedFormats, setSelectedFormats] = useState<Record<string, string>>({})
  const lastClipboard = useRef('')
  const autoTriggered = useRef(false)
  const [canShare, setCanShare] = useState(false)
  const [saveProgress, setSaveProgress] = useState<Record<string, number>>({})
  // Live transfer speed shown during the "Preparing" phase (phone pulling the
  // finished file from the server), keyed by download id, e.g. "10.2 MB/s".
  const [saveSpeed, setSaveSpeed] = useState<Record<string, string>>({})
  // ETA for that same transfer, e.g. "2:41"
  const [saveEta, setSaveEta] = useState<Record<string, string>>({})
  const fileCache = useRef<Record<string, File>>({})
  // Preserves the original source MP4 for X jobs when the user renders a 9:16
  // Tweet Card or animated GIF so switching formats takes zero re-downloads.
  const rawFileCache = useRef<Record<string, File>>({})
  // Caches the encoded real animated .gif (image/gif) for X GIF jobs.
  const gifFileCache = useRef<Record<string, File>>({})
  // iOS Safari leaks navigator.share state across calls — once a share throws
  // InvalidStateError the state is stuck until the tab reloads. Track whether
  // a share is currently in flight so repeat taps don't pile on, and detect
  // the stuck-state via the error to fall back to blob-URL download.
  const shareInFlight = useRef(false)
  const shareStateBroken = useRef(false)
  const [fileReady, setFileReady] = useState<Record<string, boolean>>({})
  const [webCodecsSupported, setWebCodecsSupported] = useState(false)
  const webCodecsProbe = useRef<Promise<boolean> | null>(null)
  const [instantProgress, setInstantProgress] = useState<Record<string, { pct: number; stage: string }>>({})
  // Tracks in-flight download IDs that can be cancelled. Holds AbortControllers + worker handles.
  const cancelHandles = useRef<Record<string, {
    stop: () => void
    abort?: AbortController
    worker?: { cancel: () => void }
  }>>({})

  // Photo jobs (gallery-dl). Separate state from `downloads` (which is for
  // yt-dlp video jobs) because the data shape is different — a single photo
  // job produces N files — but rendered in the same Downloads list.
  //
  // iOS Safari requires navigator.share to be called inside the SAME
  // synchronous tap handler as the gesture — any await between tap and
  // share() invalidates the activation token. So every file is pulled into
  // memory first (pumpPhotoJob), and `ready` flips true once Save can fire
  // share without any async work.
  type PhotoJob = PhotoCardJob & { startedAt: number; clientKey?: string }
  const [photoJobs, setPhotoJobs] = useState<PhotoJob[]>([])
  // Per job, per file index: where the phone is with that item.
  const [photoItems, setPhotoItems] = useState<Record<string, Record<number, PhotoItem>>>({})
  // Per job: file indexes the user unticked. Everything starts ticked.
  const [photoUnticked, setPhotoUnticked] = useState<Record<string, number[]>>({})
  // Pulled (and, for videos, re-encoded) files per job, by file index.
  const photoCache = useRef<Record<string, (File | undefined)[]>>({})
  // Object URLs for pulled photos, so tiles show the real picture without
  // fetching it a second time over a slow link.
  const photoUrls = useRef<Record<string, Record<number, string>>>({})
  // The server's view of each job, read by pumpPhotoJob as files appear.
  const photoServer = useRef<Record<string, { status: PhotoJob['status']; files: PhotoFile[] }>>({})
  // Abort handles for a job's pulls and its current re-encode.
  const photoAbort = useRef<Record<string, { ac: AbortController; worker?: { cancel: () => void } }>>({})

  useEffect(() => {
    webCodecsProbe.current = isWebCodecsSupported().catch(() => false)
    webCodecsProbe.current.then(setWebCodecsSupported)
  }, [])

  const requestHeaders = (json: boolean, turnstileToken?: string | null): Record<string, string> => {
    const h: Record<string, string> = {}
    if (json) h['Content-Type'] = 'application/json'
    if (turnstileToken) h['x-turnstile-token'] = turnstileToken
    return h
  }

  useEffect(() => {
    // Gate Web Share primary mode on mobile devices (iOS / Android) so Desktop
    // makes "Save file" primary and streams /api/file/:id straight to disk.
    setCanShare(canMobileShareFiles())
  }, [])

  // Load settings & local recent links on mount
  useEffect(() => {
    setSettings(loadSettings())
    setRecentLinks(loadRecentLinks())
  }, [])

  // Live system status check (runs on mount, every 60s, and on manual refresh)
  const refreshSystemStatus = useCallback(async () => {
    setStatusLoading(true)
    try {
      const res = await fetch('/api/status', { cache: 'no-store' })
      if (!res.ok) throw new Error('Status check failed')
      const data = await res.json() as SystemStatusPayload
      setSysStatus(data)
    } catch {
      setSysStatus({
        overall: 'offline',
        label: 'Offline',
        services: {
          downloads: 'offline',
          photos: 'offline',
          youtube: 'offline',
          x: 'offline',
          instagram: 'offline',
          tiktok: 'offline',
        },
        checkedAt: Date.now(),
      })
    } finally {
      setStatusLoading(false)
    }
  }, [])

  useEffect(() => {
    refreshSystemStatus()
    const id = setInterval(refreshSystemStatus, 60_000)
    return () => clearInterval(id)
  }, [refreshSystemStatus])

  const recordRecent = useCallback((rawUrl: string, title?: string) => {
    const cleanUrl = rawUrl.trim()
    if (!cleanUrl) return
    const badge = detectPlatformBadge(cleanUrl)
    let fallbackTitle = cleanUrl
    try {
      const u = new URL(cleanUrl)
      fallbackTitle = u.hostname.replace(/^www\./, '') + (u.pathname !== '/' ? u.pathname : '')
    } catch {}
    const entry: RecentLink = {
      url: cleanUrl,
      title: (title || fallbackTitle).trim().slice(0, 90),
      platform: badge?.label,
      at: Date.now(),
    }
    setRecentLinks(prev => {
      const next = [entry, ...prev.filter(item => item.url !== cleanUrl)].slice(0, MAX_RECENT_LINKS)
      saveRecentLinks(next)
      return next
    })
  }, [])

  const clearRecentLinks = () => {
    setRecentLinks([])
    saveRecentLinks([])
  }

  // While the settings sheet is open: lock the page behind it (otherwise
  // scrolling the sheet also scrolls the homepage) and close on Escape.
  useEffect(() => {
    if (!showSettings) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setShowSettings(false) }
    window.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', onKey)
    }
  }, [showSettings])

  // Save settings on change
  useEffect(() => {
    saveSettings(settings)
  }, [settings])

  // Show one gentle "Add to Home Screen" tip on iOS Safari (outside standalone PWA)
  // after the user finishes their first download, unless they dismissed it.
  const maybeShowIosInstallTip = useCallback(() => {
    if (typeof window === 'undefined' || !isIOS()) return
    const standalone =
      Boolean((navigator as any).standalone) ||
      window.matchMedia?.('(display-mode: standalone)').matches
    if (standalone) return
    try {
      if (localStorage.getItem('grabber-a2hs-dismissed') === '1') return
    } catch {}
    setShowIosInstallTip(true)
  }, [])

  const dismissIosInstallTip = () => {
    setShowIosInstallTip(false)
    try { localStorage.setItem('grabber-a2hs-dismissed', '1') } catch {}
  }

  // Silent auto-update for iOS/Android standalone Home Screen PWAs (which have no
  // browser reload button and stay suspended across deploys). Only runs when the
  // user resumes an idle standalone session with no active jobs or typed URL.
  const standaloneIdleRef = useRef(true)
  standaloneIdleRef.current =
    downloads.length === 0 &&
    photoJobs.length === 0 &&
    videos.length === 0 &&
    !loading &&
    activeTab === 'download' &&
    !url.trim()

  useEffect(() => {
    if (typeof window === 'undefined') return
    const standalone =
      Boolean((navigator as any).standalone) ||
      window.matchMedia?.('(display-mode: standalone)').matches
    if (!standalone) return

    let disposed = false
    let hiddenAt = 0
    let lastCheckedAt = 0
    let checking = false

    const checkForUpdate = async (force = false) => {
      if (disposed || checking || !standaloneIdleRef.current) return
      const now = Date.now()
      if (!force && now - lastCheckedAt < 2 * 60 * 1000) return
      // Guard against reload loops if a proxy/CDN serves an unexpected page
      try {
        const prevReload = parseInt(sessionStorage.getItem('grabber-pwa-reloaded-at') || '0', 10)
        if (Number.isFinite(prevReload) && now - prevReload < 60_000) return
      } catch {}

      const currentChunk = extractLoadedBuildChunk(document.scripts)
      if (!currentChunk) return

      checking = true
      lastCheckedAt = now
      try {
        const res = await fetch('/', {
          cache: 'reload',
          credentials: 'same-origin',
          headers: { Accept: 'text/html' },
        })
        if (!res.ok || disposed || !standaloneIdleRef.current) return
        const html = await res.text()
        if (!disposed && standaloneIdleRef.current && hasNewerStandaloneBuild(currentChunk, html)) {
          try { sessionStorage.setItem('grabber-pwa-reloaded-at', String(Date.now())) } catch {}
          window.location.reload()
        }
      } catch {
        // Offline or transient network error — stay on current build
      } finally {
        checking = false
      }
    }

    const onVisChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now()
        return
      }
      const awayMs = hiddenAt > 0 ? Date.now() - hiddenAt : 0
      hiddenAt = 0
      if (awayMs >= 30_000) {
        void checkForUpdate()
      }
    }

    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) void checkForUpdate(true)
    }

    // Also run one startup freshness check in case iOS WebApp launched from a
    // cached disk snapshot after a new deploy.
    const bootTimer = setTimeout(() => {
      void checkForUpdate(true)
    }, 800)

    document.addEventListener('visibilitychange', onVisChange)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      disposed = true
      clearTimeout(bootTimer)
      document.removeEventListener('visibilitychange', onVisChange)
      window.removeEventListener('pageshow', onPageShow)
    }
  }, [])

  // Clipboard auto-detection
  useEffect(() => {
    if (!settings.autoDetect) return

    const checkClipboard = async () => {
      try {
        // Clipboard API requires focus + secure context
        if (!document.hasFocus()) return
        const text = await navigator.clipboard.readText()
        if (text && text !== lastClipboard.current && isVideoUrl(text)) {
          lastClipboard.current = text
          setUrl(text.trim())
          // Auto-fetch info
          fetchInfo(text.trim())
        }
      } catch {
        // Permission denied or not supported — silent
      }
    }

    const onVisChange = () => {
      if (document.visibilityState === 'visible') checkClipboard()
    }

    window.addEventListener('focus', checkClipboard)
    document.addEventListener('visibilitychange', onVisChange)

    checkClipboard()

    return () => {
      window.removeEventListener('focus', checkClipboard)
      document.removeEventListener('visibilitychange', onVisChange)
    }
  }, [settings.autoDetect])

  // Auto-download best quality when info is fetched and autoBest is on
  useEffect(() => {
    if (settings.autoBest && videos.length > 0 && !autoTriggered.current) {
      autoTriggered.current = true
      for (const v of videos) {
        const bestFmt = v.formats[0]
        if (bestFmt) handleDownload(v, bestFmt.formatId, bestFmt.label)
      }
    }
  }, [videos, settings.autoBest])

  // Ticked, finished files of a job, in post order.
  const photoSelection = (job: PhotoJob): File[] => {
    const cache = photoCache.current[job.id] || []
    const items = photoItems[job.id] || {}
    const off = new Set(photoUnticked[job.id] || [])
    return job.files
      .filter(f => items[f.index]?.state === 'ready' && !off.has(f.index))
      .map(f => cache[f.index])
      .filter((f): f is File => !!f)
  }

  // SYNCHRONOUS save — pumpPhotoJob has already pulled everything into
  // memory. iOS rejects navigator.share with "request not allowed" if
  // anything awaits between the user's tap and the share() call.
  const handlePhotoSaveAll = (job: PhotoJob) => {
    const files = photoSelection(job)
    if (!job.ready || files.length === 0) {
      setError('Files still preparing — wait for the Save button.')
      return
    }
    if (typeof navigator !== 'undefined' && navigator.canShare?.({ files })) {
      navigator.share({ files }).catch((err: any) => {
        if (err?.name === 'AbortError') return
        setError(`Save failed: ${err?.message || err}`)
      })
    } else {
      handlePhotoDownloadAll(job)
    }
  }

  // Plain browser downloads for every ticked file — the reliable path on
  // desktop, where the share sheet either doesn't exist or opens a useless
  // OS flyout. Staggered clicks so Chrome's multi-download throttle shows
  // its "allow multiple downloads" prompt instead of silently dropping files.
  const handlePhotoDownloadAll = (job: PhotoJob) => {
    const files = photoSelection(job)
    if (!job.ready || files.length === 0) {
      setError('Files still preparing — wait for the Save button.')
      return
    }
    files.forEach((f, i) => {
      setTimeout(() => {
        const url = URL.createObjectURL(f)
        const a = document.createElement('a')
        a.href = url
        a.download = f.name
        document.body.appendChild(a); a.click(); document.body.removeChild(a)
        setTimeout(() => URL.revokeObjectURL(url), 2000)
      }, i * 250)
    })
  }

  const togglePhotoTick = (jobId: string, index: number) => {
    setPhotoUnticked(prev => {
      const off = new Set(prev[jobId] || [])
      if (off.has(index)) off.delete(index)
      else off.add(index)
      return { ...prev, [jobId]: [...off] }
    })
  }

  // Which items the phone re-encodes before saving. Same rule as video
  // downloads: only on iOS (everything else plays VP9/AV1 natively), for any
  // codec Photos won't import, and for every X video — X's H.264 still trips
  // Photos with its non-square SAR (see the poll handler's isTwitter note).
  const photoWillConvert = (url: string) => (f: PhotoFile) =>
    f.kind === 'video' && isIOS()
    && (isTwitterUrl(url) || (!!f.codec && f.codec !== 'h264' && f.codec !== 'hevc'))

  // Pull each file to the phone as soon as the server has it, one at a time,
  // so tiles fill in during the download instead of all at the end. Then
  // re-encode the videos Photos would refuse. Reads the server's state from
  // photoServer (the poll keeps it current), never from React state, so the
  // loop can run across many renders.
  const pumpPhotoJob = async (id: string, url: string) => {
    const ctl: { ac: AbortController; worker?: { cancel: () => void } } = { ac: new AbortController() }
    photoAbort.current[id] = ctl
    const cache: (File | undefined)[] = []
    photoCache.current[id] = cache
    photoUrls.current[id] = {}
    const log = (_msg: string) => {}
    const setItem = (i: number, v: PhotoItem) =>
      setPhotoItems(prev => ({ ...prev, [id]: { ...(prev[id] || {}), [i]: v } }))
    const aborted = () => ctl.ac.signal.aborted

    for (let i = 0; !aborted(); ) {
      const srv = photoServer.current[id]
      if (!srv) return
      const meta = srv.files[i]
      if (!meta) {
        if (srv.status === 'downloading') { await new Promise(r => setTimeout(r, 400)); continue }
        break
      }
      setItem(i, { state: 'arriving', pct: 0 })
      try {
        const r = await fetch(`/api/photos/${id}/file/${meta.index}`, { cache: 'no-store', signal: ctl.ac.signal })
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const total = parseInt(r.headers.get('content-length') || '0', 10)
        const type = r.headers.get('content-type') || 'application/octet-stream'
        const chunks: BlobPart[] = []
        if (r.body && total) {
          const reader = r.body.getReader()
          let got = 0
          let lastUi = 0
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value)
            got += value.length
            const now = performance.now()
            if (now - lastUi > 250) { lastUi = now; setItem(i, { state: 'arriving', pct: (got / total) * 100 }) }
          }
        } else {
          chunks.push(await r.blob())
        }
        const file = new File(chunks, meta.name, { type })
        cache[i] = file
        if (meta.kind !== 'video') photoUrls.current[id][i] = URL.createObjectURL(file)
        setItem(i, { state: 'raw', pct: 100 })
      } catch (err: any) {
        if (aborted()) return
        log(`couldn't fetch ${meta.name}: ${err?.message || err}`)
        setItem(i, { state: 'failed', pct: 0 })
      }
      i++
    }
    if (aborted()) return

    const files = photoServer.current[id]?.files || []
    const willConvert = photoWillConvert(url)
    const canConvert = webCodecsProbe.current ? await webCodecsProbe.current : false
    for (const f of files) {
      if (aborted()) return
      const src = cache[f.index]
      if (!src || !willConvert(f)) continue
      if (await isIosPhotosCompatibleMp4(src)) {
        setItem(f.index, { state: 'ready', pct: 100 })
        continue
      }
      if (!canConvert) {
        log(`${f.name} is ${f.codec || 'video'}, which Photos may refuse — this browser can't re-encode it`)
        continue
      }
      setItem(f.index, { state: 'converting', pct: 0 })
      log(`re-encoding ${f.name} (${f.codec || 'video'}) on device`)
      try {
        const handle = runWorker(
          src,
          { padTo9x16: false, burnSubtitles: false, srt: '' },
          (pct, stage) => setItem(f.index, { state: 'converting', pct, stage }),
          (msg) => log(`[worker] ${msg}`),
        )
        ctl.worker = handle
        const out = await handle.promise
        ctl.worker = undefined
        cache[f.index] = new File([out], f.name.replace(/\.[^.]+$/, '') + '.mp4', { type: 'video/mp4' })
        setItem(f.index, { state: 'ready', pct: 100 })
      } catch (err: any) {
        ctl.worker = undefined
        if (aborted()) return
        log(`couldn't re-encode ${f.name}: ${err?.message || err}`)
        setItem(f.index, { state: 'failed', pct: 0 })
      }
    }
    if (aborted()) return

    // Anything still 'raw' needed no work: it's final as it is.
    setPhotoItems(prev => {
      const items = { ...(prev[id] || {}) }
      for (const k of Object.keys(items)) {
        if (items[+k].state === 'raw') items[+k] = { state: 'ready', pct: 100 }
      }
      return { ...prev, [id]: items }
    })
    setPhotoJobs(prev => prev.map(j => j.id === id ? { ...j, ready: true } : j))
    haptic([15, 40, 15])
    maybeShowIosInstallTip()
    delete photoAbort.current[id]
  }

  const removePhotoJob = (id: string) => {
    const ctl = photoAbort.current[id]
    if (ctl) {
      try { ctl.ac.abort() } catch {}
      try { ctl.worker?.cancel() } catch {}
      delete photoAbort.current[id]
    }
    for (const u of Object.values(photoUrls.current[id] || {})) URL.revokeObjectURL(u)
    delete photoUrls.current[id]
    delete photoCache.current[id]
    delete photoServer.current[id]
    if (!id.startsWith('pending-')) {
      fetch(`/api/photos/${id}`, { method: 'DELETE', cache: 'no-store' }).catch(() => {})
    }
    setPhotoJobs(prev => prev.filter(j => j.id !== id))
    setPhotoItems(prev => { const n = { ...prev }; delete n[id]; return n })
    setPhotoUnticked(prev => { const n = { ...prev }; delete n[id]; return n })
  }

  // Start a gallery-dl job on the server (with instant optimistic card so there
  // is zero blank gap while POST /api/photos is in flight).
  const startPhotoJob = useCallback(async (rawUrl: string) => {
    const u = rawUrl.trim()
    if (!u) return
    setError('')
    const tempId = `pending-photo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const ac = new AbortController()
    const startedAt = Date.now()
    const optimisticJob: PhotoJob = {
      id: tempId,
      clientKey: tempId,
      url: u,
      status: 'downloading',
      files: [],
      startedAt,
    }
    photoAbort.current[tempId] = { ac }
    setPhotoJobs(prev => [optimisticJob, ...prev])

    try {
      let turnstileToken = await ensureTurnstileSession()
      let res: Response
      try {
        res = await fetch('/api/photos', {
          method: 'POST',
          headers: requestHeaders(true, turnstileToken),
          credentials: 'same-origin',
          signal: ac.signal,
          body: JSON.stringify({ url: u }),
        })
      } catch (e) {
        releaseTurnstileAttempt()
        throw e
      }
      observeTurnstileResponse(res)
      if (res.status === 403) {
        resetTurnstileSession()
        turnstileToken = await ensureTurnstileSession()
        try {
          res = await fetch('/api/photos', {
            method: 'POST',
            headers: requestHeaders(true, turnstileToken),
            credentials: 'same-origin',
            signal: ac.signal,
            body: JSON.stringify({ url: u }),
          })
        } catch (e) {
          releaseTurnstileAttempt()
          throw e
        }
        observeTurnstileResponse(res)
      }
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to start photo download')

      delete photoAbort.current[tempId]
      if (ac.signal.aborted) {
        fetch(`/api/photos/${data.id}`, { method: 'DELETE', cache: 'no-store' }).catch(() => {})
        return
      }

      recordRecent(u)
      photoServer.current[data.id] = { status: 'downloading', files: [] }
      setPhotoJobs(prev => prev.map(j => j.id === tempId ? { ...j, id: data.id } : j))

      // Poll every 1s until the server is done.
      const poll = async () => {
        try {
          const r = await fetch(`/api/photos/${data.id}`, { cache: 'no-store' })
          if (!r.ok) return
          const state = await r.json() as {
            status: PhotoJob['status']; files: PhotoFile[]; error?: string
            author?: string; site?: string; expected?: number
          }
          if (!photoServer.current[data.id]) return 'gone'
          photoServer.current[data.id] = { status: state.status, files: state.files }
          setPhotoJobs(prev => prev.map(j => j.id === data.id ? {
            ...j, status: state.status, files: state.files, error: state.error,
            author: state.author, site: state.site, expected: state.expected,
          } : j))
          return state.status
        } catch {}
      }
      const interval = setInterval(async () => {
        const st = await poll()
        if (st === 'done' || st === 'error' || st === 'gone') clearInterval(interval)
      }, 1000)
      await poll()
      pumpPhotoJob(data.id, u)
    } catch (err: any) {
      delete photoAbort.current[tempId]
      setPhotoJobs(prev => prev.filter(j => j.id !== tempId))
      if (ac.signal.aborted || err?.name === 'AbortError') return
      setError(err.message || 'Failed to start photo download')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const fetchInfo = useCallback(async (videoUrl: string) => {
    if (!videoUrl.trim()) return
    setActiveTab('download')
    // Instagram post links (/p/) and direct image links go to gallery-dl.
    if (isInstagramPostUrl(videoUrl.trim()) || isImageLink(videoUrl.trim())) {
      startPhotoJob(videoUrl)
      return
    }
    setLoading(true)
    setError('')
    setVideos([])
    setQueuedVideoIds(new Set())
    setSelectedFormats({})
    autoTriggered.current = false

    const trimmedUrl = videoUrl.trim()
    const ac = new AbortController()
    const timeoutId = setTimeout(() => ac.abort(), 45_000)

    try {
      let turnstileToken = await ensureTurnstileSession()
      const refQ = referer.trim() ? `&referer=${encodeURIComponent(referer.trim())}` : ''
      const path = `/api/info?url=${encodeURIComponent(trimmedUrl)}${refQ}`
      let res: Response
      try {
        res = await fetch(path, {
          headers: requestHeaders(false, turnstileToken),
          credentials: 'same-origin',
          signal: ac.signal,
        })
      } catch (e) {
        releaseTurnstileAttempt()
        throw e
      }
      observeTurnstileResponse(res)
      if (res.status === 403) {
        resetTurnstileSession()
        turnstileToken = await ensureTurnstileSession()
        try {
          res = await fetch(path, {
            headers: requestHeaders(false, turnstileToken),
            credentials: 'same-origin',
            signal: ac.signal,
          })
        } catch (e) {
          releaseTurnstileAttempt()
          throw e
        }
        observeTurnstileResponse(res)
      }
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to fetch')
      if (data.photoFallback) {
        startPhotoJob(trimmedUrl)
        return
      }
      const vids: VideoInfo[] = data.videos || (data.id ? [data] : [])
      if (vids.length === 0) {
        throw new Error('No downloadable videos found at this link.')
      }
      setVideos(vids)
      recordRecent(trimmedUrl, vids[0]?.title || vids[0]?.uploader)
      const defaults: Record<string, string> = {}
      for (const v of vids) {
        defaults[v.id] = v.formats[0]?.formatId || 'b'
      }
      setSelectedFormats(defaults)
    } catch (err: any) {
      const msg = err?.name === 'AbortError'
        ? 'Timed out waiting for the site to respond. Please try again.'
        : err.message || 'Failed to fetch video info'
      if (err?.name !== 'AbortError' && NO_VIDEO_HERE.test(msg)) {
        startPhotoJob(trimmedUrl)
        return
      }
      setError(msg)
    } finally {
      clearTimeout(timeoutId)
      setLoading(false)
    }
  }, [referer, startPhotoJob])

  const handleDownload = async (video: VideoInfo, formatId: string, formatLabel: string, opts: { noDirect?: boolean } = {}) => {
    haptic(10)

    setQueuedVideoIds(prev => new Set(prev).add(video.id))
    const unqueue = () => setQueuedVideoIds(prev => {
      const next = new Set(prev)
      next.delete(video.id)
      return next
    })

    const pick = video.formats.find(f => f.formatId === formatId)
    const tryDirect = !!pick?.directUrl && !opts.noDirect

    const probed = webCodecsProbe.current ? await webCodecsProbe.current : false
    const useInstant = probed

    // Direct-from-CDN fast path for X (zero server disk, automatic /api/stream fallback).
    if (tryDirect && pick?.directUrl) {
      startDirectDownload(video, formatId, pick.directUrl, formatLabel, probed, pick.streamToken)
      return
    }

    // Only reserve 85% of the unified progress bar for in-memory pull when
    // mobile Web Share will actually run `prefetchFile()`; Desktop streams
    // `/api/file/:id` directly to disk so server progress runs 0% -> 100% + ETA.
    const xferShare = !settings.verticalPad && canMobileShareFiles() ? 0.85 : 0

    // Mount an optimistic download card immediately BEFORE POST /api/download
    // returns so the UI transitions straight from Tuning -> Starting with zero
    // blank gap or layout shift.
    const tempId = `pending-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const startAc = new AbortController()
    const isGif = Boolean(video.isGif || formatLabel.startsWith('GIF'))
    const optimisticJob: DownloadJob = {
      id: tempId,
      clientKey: tempId,
      title: video.title,
      thumbnail: video.thumbnail,
      status: 'downloading',
      percent: 0, speed: '', eta: '', totalSize: '',
      url: video.url,
      formatLabel,
      xferShare,
      startedAt: Date.now(),
      tweetCard: video.tweetCard,
      ...(isGif ? { isGif: true } : {}),
    }
    cancelHandles.current[tempId] = { stop: () => {}, abort: startAc }
    setDownloads(prev => [optimisticJob, ...prev])

    try {
      const dlBody = JSON.stringify({
        url: video.url,
        formatId,
        title: video.title,
        thumbnail: video.thumbnail,
        playlistIndex: video.playlistIndex,
        verticalPad: settings.verticalPad,
        duration: video.duration,
        instantMode: useInstant,
        referer: referer.trim() || undefined,
      })
      let turnstileToken = await ensureTurnstileSession()
      let res: Response
      try {
        res = await fetch('/api/download', {
          method: 'POST',
          headers: requestHeaders(true, turnstileToken),
          credentials: 'same-origin',
          signal: startAc.signal,
          body: dlBody,
        })
      } catch (e) {
        releaseTurnstileAttempt()
        throw e
      }
      observeTurnstileResponse(res)
      if (res.status === 403) {
        resetTurnstileSession()
        turnstileToken = await ensureTurnstileSession()
        try {
          res = await fetch('/api/download', {
            method: 'POST',
            headers: requestHeaders(true, turnstileToken),
            credentials: 'same-origin',
            signal: startAc.signal,
            body: dlBody,
          })
        } catch (e) {
          releaseTurnstileAttempt()
          throw e
        }
        observeTurnstileResponse(res)
      }
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to start download')

      delete cancelHandles.current[tempId]
      if (startAc.signal.aborted) {
        fetch(`/api/cancel/${data.id}`, { method: 'POST', cache: 'no-store' }).catch(() => {})
        return
      }

      // Swap tempId -> real server job id in place (same clientKey = zero remount).
      setDownloads(prev => prev.map(d => d.id === tempId ? { ...d, id: data.id } : d))

      let stopped = false
      let donePrefetched = false

      cancelHandles.current[data.id] = {
        stop: () => { stopped = true },
      }
      const poll = async () => {
        if (stopped) return
        try {
          const r = await fetch(`/api/progress/${data.id}`, { cache: 'no-store' })
          if (!r.ok) return
          const state = await r.json()

          setDownloads(prev => prev.map(d => {
            if (d.id !== data.id) return d
            return {
              ...d,
              status: state.status,
              percent: state.percent,
              speed: state.speed || '',
              eta: state.eta || '',
              totalSize: state.totalSize || '',
              fileName: state.fileName || d.fileName,
              error: state.error || d.error,
              xferShare: state.status === 'converting' || state.status === 'subtitling' ? 0 : d.xferShare,
            }
          }))

          if (state.status === 'done' && !donePrefetched) {
            donePrefetched = true
            const ios = isIOS()
            const needsCodecTranscode = ios
              && !!state.sourceCodec
              && state.sourceCodec !== 'h264'
              && state.sourceCodec !== 'hevc'
            let isTwitter = false
            try {
              const h = new URL(video.url).hostname.replace(/^www\./, '')
              isTwitter = ios && (h === 'twitter.com' || h === 'x.com' || h === 't.co')
            } catch {}
            const wantAutoTweetCard = Boolean(settings.autoTweetCard && video.tweetCard && webCodecsSupported)
            const wantAutoGif = Boolean(isGif && !wantAutoTweetCard && !settings.verticalPad && webCodecsSupported)
            const needsWebCodecs = wantAutoTweetCard || wantAutoGif || settings.verticalPad || needsCodecTranscode || isTwitter
            const runOnDevice = webCodecsSupported && needsWebCodecs
            const fileBytes = state.fileSize || 0
            const tooBigForMemory = fileBytes > MAX_INMEMORY_BYTES

            if (runOnDevice && !tooBigForMemory) {
              setDownloads(prev => prev.map(d => d.id === data.id ? { ...d, xferShare: 0 } : d))
              prefetchAndProcess(
                data.id,
                state.fileName,
                settings.verticalPad,
                wantAutoTweetCard && video.tweetCard
                  ? { meta: video.tweetCard, showStats: settings.tweetCardStats, translate: settings.translateTweetCard, expandLongText: settings.expandTweetText }
                  : undefined,
                wantAutoGif,
              )
            } else if (!tooBigForMemory && canMobileShareFiles()) {
              prefetchFile(data.id, state.fileName)
            } else {
              setDownloads(prev => prev.map(d => d.id === data.id ? { ...d, xferShare: 0 } : d))
              triggerFileDownload(data.id, state.fileName)
            }
          }

          if (state.status === 'done' || state.status === 'error') {
            stopped = true
            haptic(state.status === 'done' ? [15, 40, 15] : [60, 40, 60])
            if (state.status === 'done') maybeShowIosInstallTip()
            return
          }
        } catch {}
      }

      const interval = setInterval(() => {
        if (stopped) {
          clearInterval(interval)
          return
        }
        poll()
      }, 500)
      poll()
    } catch (err: any) {
      delete cancelHandles.current[tempId]
      setDownloads(prev => prev.filter(d => d.id !== tempId))
      unqueue()
      if (startAc.signal.aborted || err?.name === 'AbortError') return
      setError(err.message || 'Failed to start download')
    }
  }

  // X straight from its CDN to the phone (with automatic /api/stream fallback when throttled).
  const startDirectDownload = async (
    video: VideoInfo,
    formatId: string,
    directUrl: string,
    formatLabel: string,
    canProcess: boolean,
    streamToken?: string,
  ) => {
    const id = `direct-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    const ac = new AbortController()
    cancelHandles.current[id] = { stop: () => {}, abort: ac }
    const isGif = Boolean(video.isGif || formatLabel.startsWith('GIF') || directUrl.includes('/tweet_video/'))
    const job: DownloadJob = {
      id,
      title: video.title,
      thumbnail: video.thumbnail,
      status: 'downloading',
      percent: 0, speed: '', eta: '', totalSize: '',
      url: video.url,
      formatLabel,
      direct: true,
      startedAt: Date.now(),
      tweetCard: video.tweetCard,
      ...(isGif ? { isGif: true } : {}),
    }
    setDownloads(prev => [job, ...prev])

    let blob: Blob
    const xferStart = performance.now()
    try {
      blob = await fetchInPieces(directUrl, ac.signal, (received, total, bps) => {
        const hasTotal = total > 0
        setDownloads(prev => prev.map(d => d.id !== id ? d : {
          ...d,
          percent: hasTotal ? Math.min(99, (received / total) * 100) : 0,
          speed: bps > 0 ? formatSpeed(bps) : '',
          eta: hasTotal && bps > 0 ? formatEta(Math.max(0, total - received) / bps) : '',
          totalSize: hasTotal
            ? `${(total / 1048576).toFixed(2)}MiB`
            : received > 0
              ? `${(received / 1048576).toFixed(2)}MiB`
              : '',
        }))
      }, streamToken)
    } catch (err: any) {
      if (ac.signal.aborted) return
      sendClientTelemetry('direct', false, video.url, `Direct CDN failed (${err?.message || 'error'}) → server fallback`, performance.now() - xferStart)
      delete cancelHandles.current[id]
      setDownloads(prev => prev.filter(d => d.id !== id))
      handleDownload(video, formatId, formatLabel, { noDirect: true })
      return
    }
    const xferMs = Math.round(performance.now() - xferStart)
    const sizeMb = (blob.size / 1048576).toFixed(2)
    const avgSpeed = formatSpeed(blob.size / Math.max(0.05, xferMs / 1000))

    const name = `${(video.title || 'video').slice(0, 80)}.mp4`

    // Conservative iOS Photos bypass: evaluate BEFORE marking status='done' so
    // the card never flashes premature "Ready" / "Save file" (404 window) while
    // `isIosPhotosCompatibleMp4` or WebCodecs `processOnDevice` is still running.
    const wantAutoTweetCard = Boolean(settings.autoTweetCard && video.tweetCard && canProcess)
    const wantAutoGif = Boolean(isGif && !wantAutoTweetCard && !settings.verticalPad && canProcess)
    const needsProcess = canProcess && (
      wantAutoTweetCard ||
      wantAutoGif ||
      settings.verticalPad ||
      (isIOS() && !(await isIosPhotosCompatibleMp4(blob)))
    )
    if (ac.signal.aborted) return

    if (needsProcess) {
      if (video.tweetCard || isGif) {
        rawFileCache.current[id] = new File([blob], name, { type: 'video/mp4' })
      }
      setInstantProgress(prev => ({
        ...prev,
        [id]: {
          pct: 0,
          stage: wantAutoTweetCard
            ? 'Rendering Tweet Card...'
            : wantAutoGif
              ? 'Converting to GIF...'
              : 'Starting device encoder...',
        },
      }))
      setDownloads(prev => prev.map(d => d.id !== id ? d : {
        ...d, status: 'done' as const, percent: 100, speed: '', eta: '', fileName: name,
      }))
      const encStart = performance.now()
      try {
        if (wantAutoGif) {
          await encodeGifOnDevice(id, blob, name, ac.signal)
          if (ac.signal.aborted) return
          sendClientTelemetry(
            'webcodecs',
            true,
            video.url,
            `${formatLabel} · ${sizeMb}MiB (${avgSpeed}) · real gif`,
            performance.now() - encStart,
          )
          haptic([15, 40, 15])
          maybeShowIosInstallTip()
          return
        }
        const resolvedCard = wantAutoTweetCard && video.tweetCard
          ? await resolveEnrichedTweetCard(video.url, video.tweetCard, ac.signal)
          : undefined
        if (resolvedCard && resolvedCard !== video.tweetCard) {
          setDownloads(prev => prev.map(d => d.id === id ? { ...d, tweetCard: resolvedCard } : d))
        }
        await processOnDevice(
          id,
          blob,
          name,
          settings.verticalPad,
          ac.signal,
          resolvedCard
            ? { meta: resolvedCard, showStats: settings.tweetCardStats, translate: settings.translateTweetCard, expandLongText: settings.expandTweetText }
            : undefined,
        )
        if (ac.signal.aborted) return
        sendClientTelemetry(
          'webcodecs',
          true,
          video.url,
          `${formatLabel} · ${sizeMb}MiB (${avgSpeed}) · ${wantAutoTweetCard ? 'tweet card 9:16' : 're-encoded'}`,
          performance.now() - encStart,
        )
        haptic([15, 40, 15])
        maybeShowIosInstallTip()
        return
      } catch (err: any) {
        if (ac.signal.aborted || err?.name === 'AbortError' || /cancel/i.test(err?.message || '')) return
        sendClientTelemetry('webcodecs', false, video.url, `WebCodecs failed: ${err?.message || err}`, performance.now() - encStart)
        setInstantProgress(prev => { const n = { ...prev }; delete n[id]; return n })
      }
    }
    if (ac.signal.aborted) return
    sendClientTelemetry('direct', true, video.url, `${formatLabel} · ${sizeMb}MiB (${avgSpeed})${isIOS() ? ' · iOS bypass' : ''}`, xferMs)
    fileCache.current[id] = new File([blob], name, { type: 'video/mp4' })
    setFileReady(prev => ({ ...prev, [id]: true }))
    setDownloads(prev => prev.map(d => d.id !== id ? d : {
      ...d, status: 'done' as const, percent: 100, speed: '', eta: '', fileName: name,
    }))
    delete cancelHandles.current[id]
    haptic([15, 40, 15])
    maybeShowIosInstallTip()
  }

  // Pre-fetch file from server into cache (with progress)
  const prefetchFile = async (id: string, fileName: string) => {
    const fileUrl = `/api/file/${id}`
    const name = fileName || 'video.mp4'
    const ac = new AbortController()
    const existing = cancelHandles.current[id] || { stop: () => {} }
    cancelHandles.current[id] = { ...existing, abort: ac }
    try {
      setSaveProgress(prev => ({ ...prev, [id]: 0 }))
      const res = await fetch(fileUrl, { signal: ac.signal })
      const contentLength = res.headers.get('content-length')
      const total = contentLength ? parseInt(contentLength, 10) : 0

      if (total > MAX_INMEMORY_BYTES) {
        try { await res.body?.cancel() } catch {}
        setSaveProgress(prev => { const n = { ...prev }; delete n[id]; return n })
        triggerFileDownload(id, fileName)
        return
      }

      let blob: Blob
      if (total && res.body) {
        const reader = res.body.getReader()
        const chunks: BlobPart[] = []
        let received = 0
        const t0 = performance.now()
        let lastUi = 0
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          chunks.push(value)
          received += value.length
          const now = performance.now()
          if (now - lastUi > 300) {
            lastUi = now
            const bps = received / ((now - t0) / 1000)
            setSaveProgress(prev => ({ ...prev, [id]: Math.round((received / total) * 100) }))
            setSaveSpeed(prev => ({ ...prev, [id]: formatSpeed(bps) }))
            setSaveEta(prev => ({ ...prev, [id]: formatEta((total - received) / bps) }))
          }
        }
        setSaveProgress(prev => ({ ...prev, [id]: 100 }))
        blob = new Blob(chunks, { type: 'video/mp4' })
      } else {
        setSaveProgress(prev => ({ ...prev, [id]: -1 }))
        blob = await res.blob()
      }

      if (blob.size < 1024) {
        setError('Download returned an incomplete file. Please try again.')
        setSaveProgress(prev => { const n = { ...prev }; delete n[id]; return n })
        return
      }

      if (ac.signal.aborted) return
      const ext = name.split('.').pop()?.toLowerCase()
      const mime = ext === 'webm' ? 'video/webm' : 'video/mp4'
      fileCache.current[id] = new File([blob], name, { type: mime })
      setSaveProgress(prev => { const n = { ...prev }; delete n[id]; return n })
      setSaveSpeed(prev => { const n = { ...prev }; delete n[id]; return n })
      setSaveEta(prev => { const n = { ...prev }; delete n[id]; return n })
      setFileReady(prev => ({ ...prev, [id]: true }))
      delete cancelHandles.current[id]
    } catch {
      setSaveProgress(prev => { const n = { ...prev }; delete n[id]; return n })
      setSaveSpeed(prev => { const n = { ...prev }; delete n[id]; return n })
      setSaveEta(prev => { const n = { ...prev }; delete n[id]; return n })
    }
  }

  // Run the WebCodecs worker on a file already in memory, then cache the result.
  const processOnDevice = async (
    id: string,
    rawBlob: Blob,
    name: string,
    padTo9x16: boolean,
    signal?: AbortSignal,
    tweetCard?: TweetCardRenderOptions,
  ) => {
    setInstantProgress(prev => ({
      ...prev,
      [id]: { pct: 0, stage: tweetCard ? 'Rendering Tweet Card...' : 'Starting device encoder...' },
    }))

    const handle = runWorker(
      rawBlob,
      { padTo9x16: tweetCard ? false : padTo9x16, burnSubtitles: false, srt: '', tweetCard },
      (pct, stage) => {
        setInstantProgress(prev => ({ ...prev, [id]: { pct, stage } }))
      },
    )
    const existingHandle = cancelHandles.current[id] || { stop: () => {} }
    cancelHandles.current[id] = { ...existingHandle, worker: handle }
    const processed = await handle.promise
    if (signal?.aborted) return

    const outName = name.replace(/\.[^.]+$/, '') + (tweetCard ? '_tweetcard.mp4' : '_processed.mp4')
    const outFile = new File([processed], outName, { type: 'video/mp4' })
    fileCache.current[id] = outFile
    setInstantProgress(prev => { const n = { ...prev }; delete n[id]; return n })
    setFileReady(prev => ({ ...prev, [id]: true }))
    setDownloads(prev => prev.map(d => d.id === id ? {
      ...d,
      tweetCardActive: Boolean(tweetCard),
      gifActive: false,
      fileName: outName,
      totalSize: `${(outFile.size / 1048576).toFixed(2)}MiB`,
    } : d))
    delete cancelHandles.current[id]
  }

  // Convert an X GIF's silent MP4 into a real looping animated .gif (image/gif)
  // privately on-device so iPhone Photos saves it to the Animated album and X
  // reposts it as a native GIF rather than a regular video.
  const encodeGifOnDevice = async (
    id: string,
    rawBlob: Blob,
    name: string,
    signal?: AbortSignal,
  ) => {
    setInstantProgress(prev => ({
      ...prev,
      [id]: { pct: 0, stage: 'Converting to GIF...' },
    }))
    const handle = runGifWorker(
      rawBlob,
      (pct, stage) => {
        setInstantProgress(prev => ({ ...prev, [id]: { pct, stage } }))
      },
    )
    const existingHandle = cancelHandles.current[id] || { stop: () => {} }
    cancelHandles.current[id] = { ...existingHandle, worker: handle }
    const gifBlob = await handle.promise
    if (signal?.aborted) return

    const gifName = name.replace(/\.[^.]+$/, '') + '.gif'
    const gifFile = new File([gifBlob], gifName, { type: 'image/gif' })
    gifFileCache.current[id] = gifFile
    fileCache.current[id] = gifFile
    setInstantProgress(prev => { const n = { ...prev }; delete n[id]; return n })
    setFileReady(prev => ({ ...prev, [id]: true }))
    setDownloads(prev => prev.map(d => d.id === id ? {
      ...d,
      gifActive: true,
      tweetCardActive: false,
      fileName: gifName,
      totalSize: `${(gifFile.size / 1048576).toFixed(2)}MiB`,
    } : d))
    delete cancelHandles.current[id]
  }

  // Fetch completed FxTwitter enrichment (repost count + Grok outer/quote
  // translations) if the initial fast `/api/info` returned before FxTwitter
  // finished on an uncached tweet.
  const resolveEnrichedTweetCard = async (
    tweetUrl: string,
    current: TweetCardMeta,
    signal?: AbortSignal,
  ): Promise<TweetCardMeta> => {
    if (current.enriched) return current
    const ac = new AbortController()
    const onAbort = () => ac.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => ac.abort(), 6500)
    try {
      const res = await fetch(`/api/info?url=${encodeURIComponent(tweetUrl)}&enrich=1`, {
        credentials: 'same-origin',
        signal: ac.signal,
      })
      if (!res.ok) return current
      const data = await res.json() as { videos?: VideoInfo[] }
      const enriched = data.videos?.[0]?.tweetCard
      return enriched || current
    } catch {
      return current
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  // 1-tap on-device 9:16 X Tweet Card render — reuses the cached video blob
  // with zero re-download, and keeps the original video in rawFileCache so
  // the user can switch back at any time.
  const handleRenderTweetCard = async (dl: DownloadJob) => {
    if (!dl.tweetCard || !webCodecsSupported) return
    const sourceFile = rawFileCache.current[dl.id] || fileCache.current[dl.id]
    const name = dl.fileName || `${(dl.title || 'video').slice(0, 80)}.mp4`
    if (!sourceFile) {
      if (!dl.direct) {
        const meta = await resolveEnrichedTweetCard(dl.url, dl.tweetCard)
        if (meta !== dl.tweetCard) {
          setDownloads(prev => prev.map(d => d.id === dl.id ? { ...d, tweetCard: meta } : d))
        }
        prefetchAndProcess(dl.id, name, false, {
          meta,
          showStats: settings.tweetCardStats,
          translate: settings.translateTweetCard,
          expandLongText: settings.expandTweetText,
        })
      } else {
        setError('That video is no longer in memory. Download it again.')
      }
      return
    }

    if (!rawFileCache.current[dl.id]) {
      rawFileCache.current[dl.id] = sourceFile
    }
    const ac = new AbortController()
    cancelHandles.current[dl.id] = { stop: () => {}, abort: ac }
    const t0 = performance.now()
    try {
      let meta = dl.tweetCard
      if (!meta.enriched) {
        setInstantProgress(prev => ({ ...prev, [dl.id]: { pct: 0, stage: 'Loading tweet stats...' } }))
        meta = await resolveEnrichedTweetCard(dl.url, meta, ac.signal)
        if (ac.signal.aborted) return
        if (meta !== dl.tweetCard) {
          setDownloads(prev => prev.map(d => d.id === dl.id ? { ...d, tweetCard: meta } : d))
        }
      }
      const cardOpts: TweetCardRenderOptions = {
        meta,
        showStats: settings.tweetCardStats,
        translate: settings.translateTweetCard,
        expandLongText: settings.expandTweetText,
      }
      await processOnDevice(dl.id, sourceFile, name, false, ac.signal, cardOpts)
      if (ac.signal.aborted) return
      sendClientTelemetry('webcodecs', true, dl.url, 'Tweet Card 9:16 rendered', performance.now() - t0)
      haptic([15, 40, 15])
    } catch (err: any) {
      if (ac.signal.aborted || err?.name === 'AbortError' || /cancel/i.test(err?.message || '')) return
      setInstantProgress(prev => { const n = { ...prev }; delete n[dl.id]; return n })
      delete cancelHandles.current[dl.id]
      sendClientTelemetry('webcodecs', false, dl.url, `Tweet Card failed: ${err?.message || err}`, performance.now() - t0)
      setError(`Could not render Tweet Card: ${err?.message || 'encoder error'}`)
    }
  }

  const handleRestoreOriginal = (dl: DownloadJob) => {
    const raw = rawFileCache.current[dl.id]
    if (!raw) return
    fileCache.current[dl.id] = raw
    setFileReady(prev => ({ ...prev, [dl.id]: true }))
    setDownloads(prev => prev.map(d => d.id === dl.id ? {
      ...d,
      tweetCardActive: false,
      gifActive: false,
      fileName: raw.name,
      totalSize: `${(raw.size / 1048576).toFixed(2)}MiB`,
    } : d))
    haptic(10)
  }

  const handleRestoreGif = async (dl: DownloadJob) => {
    const cachedGif = gifFileCache.current[dl.id]
    if (cachedGif) {
      fileCache.current[dl.id] = cachedGif
      setFileReady(prev => ({ ...prev, [dl.id]: true }))
      setDownloads(prev => prev.map(d => d.id === dl.id ? {
        ...d,
        gifActive: true,
        tweetCardActive: false,
        fileName: cachedGif.name,
        totalSize: `${(cachedGif.size / 1048576).toFixed(2)}MiB`,
      } : d))
      haptic(10)
      return
    }
    const raw = rawFileCache.current[dl.id] || fileCache.current[dl.id]
    if (!raw || !webCodecsSupported) return
    if (!rawFileCache.current[dl.id]) rawFileCache.current[dl.id] = raw
    const ac = new AbortController()
    cancelHandles.current[dl.id] = { stop: () => {}, abort: ac }
    try {
      await encodeGifOnDevice(dl.id, raw, raw.name || `${(dl.title || 'gif').slice(0, 80)}.mp4`, ac.signal)
      haptic([15, 40, 15])
    } catch (err: any) {
      if (ac.signal.aborted || err?.name === 'AbortError' || /cancel/i.test(err?.message || '')) return
      setInstantProgress(prev => { const n = { ...prev }; delete n[dl.id]; return n })
      delete cancelHandles.current[dl.id]
      setError(`Could not convert to GIF: ${err?.message || 'encoder error'}`)
    }
  }

  const handleSwitchToMp4 = async (dl: DownloadJob) => {
    const raw = rawFileCache.current[dl.id]
    if (!raw) return
    // On iPhone, X GIF MP4s are `iso5` audio-less files that Photos rejects unless
    // transcoded to standard isom MP4 first; desktop can save the raw MP4 instantly.
    if (isIOS() && webCodecsSupported && !(await isIosPhotosCompatibleMp4(raw))) {
      const ac = new AbortController()
      cancelHandles.current[dl.id] = { stop: () => {}, abort: ac }
      try {
        await processOnDevice(dl.id, raw, raw.name, false, ac.signal)
        haptic(10)
      } catch (err: any) {
        if (ac.signal.aborted || err?.name === 'AbortError' || /cancel/i.test(err?.message || '')) return
        setInstantProgress(prev => { const n = { ...prev }; delete n[dl.id]; return n })
        delete cancelHandles.current[dl.id]
        handleRestoreOriginal(dl)
      }
      return
    }
    handleRestoreOriginal(dl)
  }

  // Fetch raw video from server, then process locally via WebCodecs worker.
  const prefetchAndProcess = async (
    id: string,
    fileName: string,
    padTo9x16: boolean,
    tweetCard?: TweetCardRenderOptions,
    wantGif?: boolean,
  ) => {
    const fileUrl = `/api/file/${id}`
    const name = fileName || 'video.mp4'

    const ac = new AbortController()
    const existing = cancelHandles.current[id] || { stop: () => {} }
    cancelHandles.current[id] = { ...existing, abort: ac }

    try {
      setSaveProgress(prev => ({ ...prev, [id]: 0 }))
      const res = await fetch(fileUrl, { signal: ac.signal })
      const contentLength = res.headers.get('content-length')
      const total = contentLength ? parseInt(contentLength, 10) : 0
      let rawBlob: Blob
      if (total && res.body) {
        const reader = res.body.getReader()
        const chunks: BlobPart[] = []
        let received = 0
        const t0 = performance.now()
        let lastUi = 0
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          chunks.push(value)
          received += value.length
          const now = performance.now()
          if (now - lastUi > 300) {
            lastUi = now
            const bps = received / ((now - t0) / 1000)
            setSaveProgress(prev => ({ ...prev, [id]: Math.round((received / total) * 100) }))
            setSaveSpeed(prev => ({ ...prev, [id]: formatSpeed(bps) }))
            setSaveEta(prev => ({ ...prev, [id]: formatEta((total - received) / bps) }))
          }
        }
        rawBlob = new Blob(chunks, { type: 'video/mp4' })
      } else {
        setSaveProgress(prev => ({ ...prev, [id]: -1 }))
        rawBlob = await res.blob()
      }
      setSaveProgress(prev => { const n = { ...prev }; delete n[id]; return n })
      setSaveSpeed(prev => { const n = { ...prev }; delete n[id]; return n })
      setSaveEta(prev => { const n = { ...prev }; delete n[id]; return n })

      if (rawBlob.size < 1024) {
        setError('Download returned an incomplete file. Please try again.')
        return
      }

      if (!padTo9x16 && !tweetCard && !wantGif && isIOS() && await isIosPhotosCompatibleMp4(rawBlob)) {
        if (ac.signal.aborted) return
        fileCache.current[id] = new File([rawBlob], name, { type: 'video/mp4' })
        setFileReady(prev => ({ ...prev, [id]: true }))
        delete cancelHandles.current[id]
        return
      }
      if (ac.signal.aborted) return

      if (tweetCard || wantGif) {
        rawFileCache.current[id] = new File([rawBlob], name, { type: 'video/mp4' })
      }
      if (wantGif) {
        await encodeGifOnDevice(id, rawBlob, name, ac.signal)
        return
      }
      await processOnDevice(id, rawBlob, name, padTo9x16, ac.signal, tweetCard)
    } catch (err: any) {
      if (err?.name === 'AbortError' || /cancel/i.test(err?.message || '')) return
      setInstantProgress(prev => { const n = { ...prev }; delete n[id]; return n })
      setSaveProgress(prev => { const n = { ...prev }; delete n[id]; return n })
      prefetchFile(id, fileName)
    }
  }

  // Called from user tap — must be synchronous (no awaits before navigator.share)
  const handleSaveToPhotos = async (id: string, fileName: string) => {
    const cached = fileCache.current[id]
    if (!cached) {
      if (id.startsWith('direct-')) {
        setError('That video is no longer in memory. Download it again.')
        return
      }
      prefetchFile(id, fileName)
      return
    }

    const safeName = (cached.name || 'video.mp4').replace(/[^\w.\-]/g, '_').replace(/_+/g, '_')
    const mime = cached.type || (/\.gif$/i.test(safeName) ? 'image/gif' : 'video/mp4')
    const safeFile = new File([cached], safeName, { type: mime })

    if (shareStateBroken.current) {
      handleDirectDownload(id, fileName)
      return
    }
    if (shareInFlight.current) return
    if (navigator.canShare && !navigator.canShare({ files: [safeFile] })) {
      handleDirectDownload(id, fileName)
      return
    }

    shareInFlight.current = true
    try {
      await navigator.share({ files: [safeFile] })
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      const dl = downloads.find(d => d.id === id)
      sendClientTelemetry('share', false, dl?.url, `Save/Share failed: ${err?.name || ''} ${err?.message || err}`.trim())
      if (err?.name === 'InvalidStateError') {
        shareStateBroken.current = true
        handleDirectDownload(id, fileName)
      }
    } finally {
      shareInFlight.current = false
    }
  }

  // Direct download from cached file — uses blob URL so it works on mobile too
  const handleDirectDownload = (id: string, fileName: string) => {
    const cached = fileCache.current[id]
    if (cached) {
      const safeName = (cached.name || fileName || 'video.mp4').replace(/[^\w.\-]/g, '_').replace(/_+/g, '_')
      const blobUrl = URL.createObjectURL(cached)
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = safeName
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
      return
    }
    triggerFileDownload(id, fileName)
  }

  // Browser download fallback
  const triggerFileDownload = (id: string, fileName: string) => {
    const fileUrl = `/api/file/${id}`
    const name = fileName || 'video.mp4'
    const a = document.createElement('a')
    a.href = fileUrl
    a.download = name
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
  }

  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (text) {
        setUrl(text.trim())
        fetchInfo(text.trim())
      }
    } catch {
      inputRef.current?.focus()
    }
  }

  const inputRef = useRef<HTMLInputElement>(null)

  // Support `/?url=...` (or `/?u=...`) so a 1-tap iPhone Share Sheet Shortcut
  // can hand any X/IG/YouTube link directly to Grabber and auto-fetch it.
  useEffect(() => {
    if (urlParamHandled.current || typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    const incoming = (params.get('url') || params.get('u') || '').trim()
    if (!incoming) return
    urlParamHandled.current = true
    setUrl(incoming)
    try {
      const clean = new URL(window.location.href)
      clean.searchParams.delete('url')
      clean.searchParams.delete('u')
      window.history.replaceState({}, '', clean.pathname + clean.search + clean.hash)
    } catch {}
    fetchInfo(incoming)
  }, [fetchInfo])

  const handleReload = async () => {
    // Abort/cancel any in-flight video or photo jobs and release blobs/URLs
    for (const id of Object.keys(cancelHandles.current)) {
      const h = cancelHandles.current[id]
      try { h?.stop() } catch {}
      try { h?.abort?.abort() } catch {}
      try { h?.worker?.cancel() } catch {}
      if (!id.startsWith('direct-') && !id.startsWith('pending-')) {
        fetch(`/api/cancel/${id}`, { method: 'POST', cache: 'no-store' }).catch(() => {})
      }
    }
    cancelHandles.current = {}
    for (const j of photoJobs) {
      removePhotoJob(j.id)
    }

    // Clear everything first
    setUrl('')
    setVideos([])
    setQueuedVideoIds(new Set())
    setError('')
    setDownloads([])
    setSaveProgress({})
    setSaveSpeed({})
    setSaveEta({})
    setInstantProgress({})
    setFileReady({})
    fileCache.current = {}
    rawFileCache.current = {}
    gifFileCache.current = {}
    autoTriggered.current = false

    // Try to read clipboard and auto-paste
    try {
      const text = await navigator.clipboard.readText()
      if (text?.trim()) {
        const clipUrl = text.trim()
        setUrl(clipUrl)
        fetchInfo(clipUrl)
        return
      }
    } catch {
      // Clipboard API not available (iOS Safari, permission denied, etc.)
    }

    // Fallback: focus input so user can paste manually
    inputRef.current?.focus()
  }

  const removeDownload = (id: string) => {
    const handle = cancelHandles.current[id]
    if (handle) {
      try { handle.stop() } catch {}
      try { handle.abort?.abort() } catch {}
      try { handle.worker?.cancel() } catch {}
      delete cancelHandles.current[id]
    }
    delete fileCache.current[id]
    delete rawFileCache.current[id]
    delete gifFileCache.current[id]
    setFileReady(prev => { if (!(id in prev)) return prev; const n = { ...prev }; delete n[id]; return n })
    setSaveProgress(prev => { if (!(id in prev)) return prev; const n = { ...prev }; delete n[id]; return n })
    setSaveSpeed(prev => { if (!(id in prev)) return prev; const n = { ...prev }; delete n[id]; return n })
    setSaveEta(prev => { if (!(id in prev)) return prev; const n = { ...prev }; delete n[id]; return n })
    setInstantProgress(prev => { if (!(id in prev)) return prev; const n = { ...prev }; delete n[id]; return n })
    setDownloads(prev => prev.filter(d => d.id !== id))
  }

  const handleCancelDownload = async (id: string) => {
    const handle = cancelHandles.current[id]
    if (handle) {
      try { handle.stop() } catch {}
      try { handle.abort?.abort() } catch {}
      try { handle.worker?.cancel() } catch {}
      delete cancelHandles.current[id]
    }

    if (!id.startsWith('direct-') && !id.startsWith('pending-')) {
      try {
        await fetch(`/api/cancel/${id}`, { method: 'POST', cache: 'no-store' })
      } catch {}
    }

    // 3. Clear any per-id progress state
    setSaveProgress(prev => { const n = { ...prev }; delete n[id]; return n })
    setSaveSpeed(prev => { const n = { ...prev }; delete n[id]; return n })
    setSaveEta(prev => { const n = { ...prev }; delete n[id]; return n })
    setInstantProgress(prev => { const n = { ...prev }; delete n[id]; return n })
    setFileReady(prev => { const n = { ...prev }; delete n[id]; return n })
    delete fileCache.current[id]
    delete rawFileCache.current[id]
    delete gifFileCache.current[id]

    // 4. Update the download card — mark cancelled
    setDownloads(prev => prev.map(d => d.id === id ? {
      ...d,
      status: 'error' as any,
      error: 'Cancelled',
      speed: '',
      eta: '',
      totalSize: '',
    } : d))
  }

  // Video and photo jobs share the Downloads list, newest first.
  const feed: ({ kind: 'video'; t: number; dl: DownloadJob } | { kind: 'photo'; t: number; job: PhotoJob })[] = [
    ...downloads.map(dl => ({ kind: 'video' as const, t: dl.startedAt || 0, dl })),
    ...photoJobs.map(job => ({ kind: 'photo' as const, t: job.startedAt, job })),
  ].sort((a, b) => b.t - a.t)

  // Only terminal jobs: converting/subtitling videos and photo jobs still
  // pulling or re-encoding are active work, not "completed".
  const clearCompleted = () => {
    const terminalIds: string[] = []
    for (const d of downloads) {
      const active = d.status === 'downloading' || d.status === 'converting' || d.status === 'subtitling'
      const busy = active || saveProgress[d.id] !== undefined || !!instantProgress[d.id]
      if (!busy && (d.status === 'done' || d.status === 'error')) {
        terminalIds.push(d.id)
      }
    }
    if (terminalIds.length > 0) {
      for (const id of terminalIds) {
        delete fileCache.current[id]
        delete rawFileCache.current[id]
        delete gifFileCache.current[id]
        delete cancelHandles.current[id]
      }
      const drop = new Set(terminalIds)
      setFileReady(prev => {
        const n = { ...prev }
        for (const id of terminalIds) delete n[id]
        return n
      })
      setDownloads(prev => prev.filter(d => !drop.has(d.id)))
    }
    for (const j of photoJobs) if (j.ready || j.status === 'error') removePhotoJob(j.id)
  }

  return (
    <div className="min-h-[100dvh] flex flex-col items-center sm:px-4 sm:py-6">
      {/* App shell — the whole app lives in a molded slate box centered on
          the black page (full-bleed on phones, boxed from sm: up). */}
      <div className="app-shell w-full max-w-lg flex-1 flex flex-col overflow-hidden">
      {/* Invisible Turnstile bot check (renders nothing when site key is unset) */}
      <TurnstileGate />

      {/* Toolbar — live system status + compact editor toggle + settings */}
      <header className="w-full px-3 pt-3">
        <div className="toolbar flex items-center justify-between gap-2 px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-text-primary">
          <button
            type="button"
            onClick={() => { setShowStatusModal(true); refreshSystemStatus() }}
            className="py-1 px-1.5 -ml-0.5 inline-flex items-center gap-1.5 font-bold tracking-[0.1em] hover:text-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
            title="View live system status"
          >
            <span
              className={`inline-block h-2 w-2 border border-subtle ${
                !sysStatus
                  ? 'bg-[#7b8499] animate-pulse'
                  : sysStatus.overall === 'online'
                    ? 'bg-[#1e7c2c]'
                    : sysStatus.overall === 'busy' || sysStatus.overall === 'degraded'
                      ? 'bg-[#d99b1e] animate-pulse'
                      : 'bg-[#ab2f3b]'
              }`}
              aria-hidden
            />
            <span>{sysStatus ? sysStatus.label : 'Checking…'}</span>
          </button>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setActiveTab(activeTab === 'editor' ? 'download' : 'editor')}
              className={`${activeTab === 'editor' ? 'raised-sel' : 'raised'} px-2 py-1 text-[10px] font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50`}
              title={activeTab === 'editor' ? 'Back to Downloader' : 'Open Local Video Editor'}
            >
              <span className="inline-flex items-center gap-1">
                {activeTab === 'editor' ? <><Download size={11} /> Download</> : <><Sliders size={11} /> Editor</>}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setShowSettings(!showSettings)}
              className="raised px-2 py-1 text-[10px] font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
              title="Settings"
            >
              <span className="inline-flex items-center gap-1"><Settings size={11} /> Settings</span>
            </button>
          </div>
        </div>
      </header>

      {/* Settings — clean grouped retro bottom sheet */}
      {showSettings && (
        <div className="fixed inset-0 z-50">
          <div
            className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-backdrop-in"
            onClick={() => setShowSettings(false)}
          />
          <div
            className="absolute bottom-0 inset-x-0 mx-auto w-full max-w-lg sheet-panel max-h-[85vh] overflow-y-auto overscroll-contain px-4 pt-3 space-y-3.5 animate-sheet-up"
            style={{ paddingBottom: 'calc(1.25rem + env(safe-area-inset-bottom))' }}
          >
            <div className="mx-auto h-1.5 w-10 bg-surface-2 border border-subtle" />

            <div className="flex items-center justify-between gap-2 pb-2 border-b border-subtle/35">
              <p className="pixel-head text-xs font-bold uppercase tracking-[0.22em]">Settings</p>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setSettings(defaultSettings)}
                  className="raised px-2.5 py-1 text-[10px] font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                >
                  Reset
                </button>
                <button
                  type="button"
                  onClick={() => setShowSettings(false)}
                  className="raised h-7 w-7 grid place-items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                  aria-label="Close settings"
                >
                  <X size={13} />
                </button>
              </div>
            </div>

            {([
              {
                heading: 'General',
                items: [
                  {
                    key: 'autoDetect' as const,
                    title: 'Clipboard Watch',
                    hint: 'Auto-fetch copied links',
                  },
                  {
                    key: 'autoBest' as const,
                    title: 'Auto Best Quality',
                    hint: 'Skip format picker',
                  },
                  {
                    key: 'verticalPad' as const,
                    title: '9:16 Black Bars',
                    hint: 'Vertical pad for Reels',
                  },
                ],
              },
              {
                heading: 'X Tweet Card',
                items: [
                  {
                    key: 'autoTweetCard' as const,
                    title: 'Auto Tweet Card',
                    hint: 'Wrap X videos automatically',
                  },
                  {
                    key: 'tweetCardStats' as const,
                    title: 'Show Stats Bar',
                    hint: 'Replies, reposts & likes',
                  },
                  {
                    key: 'translateTweetCard' as const,
                    title: 'Auto-Translate',
                    hint: 'English via X Grok',
                  },
                  {
                    key: 'expandTweetText' as const,
                    title: 'Full Long Tweets',
                    hint: 'Expand long posts on card',
                  },
                ],
              },
            ]).map((group) => (
              <div key={group.heading} className="space-y-1.5">
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-text-secondary px-0.5">
                  {group.heading}
                </p>
                <div className="settings-group divide-y divide-[#363b46]/25">
                  {group.items.map((item) => {
                    const enabled = settings[item.key]
                    return (
                      <div key={item.key} className="flex items-center justify-between gap-4 px-3 py-2.5">
                        <div className="min-w-0">
                          <p className="text-[13px] font-bold text-text-primary leading-tight">{item.title}</p>
                          <p className="text-[11px] text-text-muted leading-snug mt-0.5">{item.hint}</p>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={enabled}
                          aria-pressed={enabled}
                          onClick={() => setSettings((s) => ({ ...s, [item.key]: !s[item.key] }))}
                          className="retro-toggle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                        >
                          <span className="retro-led" aria-hidden />
                          <span>{enabled ? 'ON' : 'OFF'}</span>
                        </button>
                      </div>
                    )
                  })}
                </div>
              </div>
            ))}

            <p className="text-[11px] text-text-muted text-center pt-1">
              {webCodecsSupported ? 'On-device encoder' : 'Direct mode'} · 500 MB / 45 min max · Auto-deletes
            </p>
          </div>
        </div>
      )}

      {/* Main content */}
      <main className="flex-1 px-4 py-5 w-full space-y-4">
        {/* Hero — pixel wordmark */}
        <div className="text-center pt-0.5 pb-1">
          <PixelWordmark />
        </div>

        {activeTab === 'editor' ? (
          <UploadPanel />
        ) : (
        <>
        {/* URL Input */}
        <div className="space-y-2.5">
          <div className="flex gap-2">
            <div className="relative flex-1 min-w-0">
              <input
                ref={inputRef}
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && fetchInfo(url)}
                placeholder='Paste a YouTube, X, Instagram, or TikTok link...'
                className={`w-full h-10 inset-field pl-3.5 text-sm outline-none transition-colors ${
                  url.trim() ? 'pr-20' : 'pr-3.5'
                }`}
              />
              {url.trim() && (
                <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-1">
                  {(() => {
                    const badge = detectPlatformBadge(url)
                    if (!badge) return null
                    return (
                      <span
                        className="px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white leading-none border border-white/20"
                        style={{ background: badge.bg }}
                      >
                        {badge.label}
                      </span>
                    )
                  })()}
                  <button
                    type="button"
                    onClick={() => { setUrl(''); inputRef.current?.focus() }}
                    className="h-6 w-6 grid place-items-center text-[#9aa5bb] hover:text-white transition-colors"
                    title="Clear URL"
                    aria-label="Clear URL"
                  >
                    <X size={13} />
                  </button>
                </div>
              )}
            </div>
            {/* One-tap Paste & Fetch */}
            <button
              onClick={handlePaste}
              disabled={loading}
              className="h-10 px-3 raised text-xs font-bold inline-flex items-center justify-center gap-1.5 flex-shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
              title="Paste from clipboard and fetch"
              aria-label="Paste link and fetch"
            >
              <ClipboardPaste size={15} />
              <span>Paste</span>
            </button>
          </div>

          {/* Direct media links only. A .m3u8/.mp4 pasted straight in usually
              comes from a CDN that checks the referring page's headers — a
              browser sends those automatically, a server fetch has to be told.
              Hidden for normal site URLs, where the extractor handles it. */}
          {isDirectMediaUrl(url) && (
            <div className="space-y-1">
              <input
                type="url"
                value={referer}
                onChange={(e) => setReferer(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && fetchInfo(url)}
                placeholder="Referer — the page this link came from (optional)"
                className="w-full h-9 inset-field px-3 text-xs outline-none transition-colors"
              />
              <p className="text-[10px] text-text-muted">
                Direct link detected. If it fails, paste the page URL above — many CDNs
                reject requests without it. Signed links can also be IP-bound or expire.
              </p>
            </div>
          )}

          {/* Fetch — clean full-width primary CTA */}
          <button
            onClick={() => fetchInfo(url)}
            disabled={!url.trim() || loading}
            className="w-full h-10 px-4 raised-accent text-sm transition-colors flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
          >
            {loading ? <Loader size={16} className="animate-spin" /> : <Download size={16} />}
            {loading ? 'Fetching…' : 'Fetch'}
          </button>
        </div>

        {/* Error */}
        {error && (
          <div className="panel flex items-center gap-2 px-4 py-3 text-sm font-semibold text-danger animate-fade-in">
            <AlertCircle size={16} className="flex-shrink-0" />
            <span className="flex-1">{error}</span>
            <button
              onClick={() => setBugModal({ kind: 'bug', url: url.trim() || undefined, error })}
              className="raised px-2 py-1 text-[10px] font-bold text-text-primary flex items-center gap-1 flex-shrink-0"
              title="Report this error"
            >
              <Bug size={11} /> Report
            </button>
            <button onClick={() => setError('')} className="h-8 w-8 grid place-items-center rounded-md text-danger/60 hover:text-danger hover:bg-danger/10 transition-colors" title="Dismiss">
              <X size={14} />
            </button>
          </div>
        )}

        {/* Gentle iOS Home Screen install tip (shown once after first completed download) */}
        {showIosInstallTip && (
          <div className="panel flex items-start gap-2.5 px-3.5 py-2.5 text-xs animate-fade-in">
            <Share size={15} className="text-accent flex-shrink-0 mt-0.5" />
            <div className="flex-1 space-y-0.5">
              <p className="font-semibold text-text-primary">Use Grabber like an iPhone app</p>
              <p className="text-text-muted">
                Tap Safari&apos;s <span className="font-semibold text-text-primary">Share</span> button → <span className="font-semibold text-text-primary">Add to Home Screen</span> for 1-tap access.
              </p>
            </div>
            <button onClick={dismissIosInstallTip} className="text-text-muted hover:text-text-primary p-1" aria-label="Dismiss tip">
              <X size={14} />
            </button>
          </div>
        )}

        {/* Video Info Cards — shown when Auto Best Quality is OFF so user can pick resolution */}
        {!settings.autoBest && videos.some(v => !queuedVideoIds.has(v.id)) && (
          <div className="space-y-3">
            {videos.length > 1 && (
              <p className="pixel-head text-xs font-bold uppercase tracking-[0.18em]">{videos.length} videos found</p>
            )}
            {videos.map((video, idx) => queuedVideoIds.has(video.id) ? null : (
              <div key={video.id} className="panel overflow-hidden animate-fade-in">
                {video.thumbnail && (
                  <div className="relative">
                    <img
                      src={video.thumbnail}
                      alt=""
                      className="w-full h-44 object-cover"
                    />
                    {video.duration > 0 && (
                      <span className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-black/75 text-white text-[11px] font-semibold tabular-nums leading-none">
                        {formatDuration(video.duration)}
                      </span>
                    )}
                  </div>
                )}
                <div className="p-4 space-y-4">
                  <div className="space-y-1">
                    {/* Metadata row — the fastest way to confirm you grabbed the
                        right post: author + date (duration lives on the thumbnail
                        pill; it only appears here when there's no thumbnail). */}
                    {(video.uploader || formatUploadDate(video.uploadDate) || (video.duration > 0 && !video.thumbnail)) && (
                      <p className="text-sm font-medium text-text-primary flex flex-wrap items-center gap-x-1.5">
                        {videos.length > 1 && <span className="text-accent">#{idx + 1}</span>}
                        {video.uploader && <span>{video.uploader}</span>}
                        {formatUploadDate(video.uploadDate) && (
                          <><span className="text-text-muted">·</span><span className="text-text-secondary font-normal">{formatUploadDate(video.uploadDate)}</span></>
                        )}
                        {video.duration > 0 && !video.thumbnail && (
                          <><span className="text-text-muted">·</span><span className="text-text-secondary font-normal">{formatDuration(video.duration)}</span></>
                        )}
                      </p>
                    )}
                    <h3 className={`line-clamp-2 ${video.uploader ? 'text-sm font-normal text-text-secondary' : 'text-base font-semibold text-text-primary'}`}>
                      {videos.length > 1 && !video.uploader && <span className="text-accent mr-1.5">#{idx + 1}</span>}
                      {video.title}
                    </h3>
                  </div>

                  {/* Format selector */}
                  {!settings.autoBest && (
                    <>
                      <div className="flex flex-wrap gap-2">
                        {video.formats.map((f) => {
                          const selected = (selectedFormats[video.id] || video.formats[0]?.formatId) === f.formatId
                          return (
                            <button
                              key={f.formatId}
                              onClick={() => setSelectedFormats(prev => ({ ...prev, [video.id]: f.formatId }))}
                              className={`px-3 h-8 rounded-md text-xs border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 ${
                                selected
                                  ? 'raised-sel font-semibold'
                                  : 'raised font-medium'
                              }`}
                            >
                              {f.label}
                              {/* Two-tone hierarchy in both states: bright resolution,
                                  muted size — on the filled pill that's black at ~70%. */}
                              {f.filesize ? <span className={`ml-1 font-normal ${selected ? 'text-white/80' : 'opacity-60'}`}>· {formatSize(f.filesize)}</span> : null}
                              {f.best && f.label !== 'Best Quality' ? (
                                <span className={`ml-1.5 text-[10px] font-semibold uppercase tracking-wide ${selected ? 'text-white/70' : 'text-danger'}`}>Best</span>
                              ) : null}
                            </button>
                          )
                        })}
                      </div>
                      <button
                        onClick={() => {
                          const fmtId = selectedFormats[video.id] || video.formats[0]?.formatId
                          const fmt = video.formats.find(f => f.formatId === fmtId)
                          handleDownload(video, fmtId, fmt?.label || 'Best Quality')
                        }}
                        className="w-full h-10 px-4 raised text-sm transition-colors flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                      >
                        <Download size={16} />
                        Download{videos.length > 1 ? ` #${idx + 1}` : ''}
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}

            {/* Download All button for multi-video — only the ones not
                already started, so a second tap can't queue duplicates. */}
            {videos.filter(v => !queuedVideoIds.has(v.id)).length > 1 && !settings.autoBest && (
              <button
                onClick={() => {
                  for (const v of videos) {
                    if (queuedVideoIds.has(v.id)) continue
                    const fmtId = selectedFormats[v.id] || v.formats[0]?.formatId
                    const fmt = v.formats.find(f => f.formatId === fmtId)
                    handleDownload(v, fmtId, fmt?.label || 'Best Quality')
                  }
                }}
                className="w-full h-10 px-4 raised text-sm transition-colors flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
              >
                <Download size={16} />
                Download All ({videos.filter(v => !queuedVideoIds.has(v.id)).length} videos)
              </button>
            )}
          </div>
        )}

        {/* Downloads — video jobs, photo/carousel jobs, and the 1:1 Tuning card
            share the exact same slot and geometry so Tuning -> Starting -> 15% ->
            Ready never disappears or shifts a single pixel. */}
        {(() => {
          const showTuningCard =
            (loading && videos.length === 0) ||
            (settings.autoBest && videos.length > 0 && videos.some(v => !queuedVideoIds.has(v.id)))
          if (!showTuningCard && feed.length === 0) return null
          return (
          <div className="pt-2 space-y-3">
            <div className="flex items-center justify-between px-0.5">
              <h3 className="pixel-head text-xs font-bold uppercase tracking-[0.24em]">Downloads</h3>
              {/* Only terminal jobs are clearable — converting/subtitling are
                  still active work, not "completed". */}
              {(downloads.some(d => d.status === 'done' || d.status === 'error') || photoJobs.some(j => j.ready || j.status === 'error')) && (
                <button
                  onClick={clearCompleted}
                  className="pixel-head text-[10px] font-bold uppercase tracking-[0.14em] hover:text-[#ffd54a] hover:underline transition-colors"
                >
                  Clear completed
                </button>
              )}
            </div>
            {showTuningCard && (
              <div className="panel p-3" aria-hidden>
                <ScanBanner mode="tuning" pct={0} chip="Tuning…" />
                <div className="mt-2.5 px-0.5">
                  <div className="flex items-center justify-between gap-2 h-7">
                    <div className="h-3.5 w-3/5 bg-surface-2/80 animate-pulse" />
                  </div>
                  <div className="h-3 w-16 bg-surface-2/60 mt-0.5 animate-pulse" />
                  <div className="mt-1.5 text-xs text-text-muted font-mono">
                    <span className="text-text-secondary">Fetching link…</span>
                  </div>
                </div>
              </div>
            )}
            {feed.map((entry) => {
              if (entry.kind === 'photo') {
                const job = entry.job
                return (
                  <PhotoCard
                    key={job.clientKey || job.id}
                    job={job}
                    items={photoItems[job.id] || {}}
                    unticked={photoUnticked[job.id] || []}
                    willConvert={photoWillConvert(job.url)}
                    srcFor={(i) => photoUrls.current[job.id]?.[i]}
                    canSavePhotos={isIOS() && canShare}
                    onToggle={(i) => togglePhotoTick(job.id, i)}
                    onSave={() => handlePhotoSaveAll(job)}
                    onDownload={() => handlePhotoDownloadAll(job)}
                    onRemove={() => removePhotoJob(job.id)}
                  />
                )
              }
              const dl = entry.dl
              const active = dl.status === 'downloading' || dl.status === 'converting' || dl.status === 'subtitling'
              const busy = active || saveProgress[dl.id] !== undefined || !!instantProgress[dl.id]
              const device = instantProgress[dl.id]
              const prep = saveProgress[dl.id]
              // The server's download and the phone's pull read as one
              // "Downloading" run: the first (1 - share) of the bar is the
              // server, the rest is the pull (see xferShare in handleDownload).
              const share = dl.xferShare || 0
              const mergedPull = share > 0 && dl.status === 'done' && !device && prep !== undefined
              const dlPct = dl.status === 'downloading' ? dl.percent * (1 - share)
                : mergedPull ? (1 - share) * 100 + Math.max(0, prep ?? 0) * share
                : 0
              // What the banner draws — same priority order as the action area.
              const scan: { mode: ScanMode; pct: number; chip: string } =
                dl.status === 'error' ? { mode: 'error', pct: 0, chip: 'Signal lost' }
                : dl.status === 'downloading' ? { mode: 'download', pct: dlPct, chip: dlPct > 0 ? scanPct(dlPct) : (dl.totalSize || 'Starting…') }
                : active ? { mode: 'convert', pct: dl.percent, chip: scanChip(dl.status === 'subtitling' ? 'Subs' : 'Encode', dl.percent) }
                : device ? {
                  mode: 'convert',
                  pct: device.pct,
                  chip: scanChip(
                    /tweet card/i.test(device.stage)
                      ? 'Card'
                      : /gif/i.test(device.stage)
                        ? 'GIF'
                        : 'Device',
                    device.pct,
                  ),
                }
                : mergedPull ? { mode: 'download', pct: dlPct, chip: scanPct(dlPct) }
                : prep !== undefined ? { mode: 'prepare', pct: prep, chip: scanChip('→ Phone', prep) }
                : { mode: 'ready', pct: 100, chip: dl.tweetCardActive ? 'Card Ready' : dl.gifActive ? 'GIF Ready' : 'Ready' }
              return (
              <div
                key={dl.clientKey || dl.id}
                className="panel p-3"
              >
                <ScanBanner thumbnail={dl.thumbnail} mode={scan.mode} pct={scan.pct} chip={scan.chip} />
                <div className="mt-2.5 px-0.5">
                  <div className="min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      {/* Receipt, not headline — match the result card's demoted
                          title treatment, single line. */}
                      <p className="text-[13px] font-semibold text-text-primary truncate leading-snug">{dl.title}</p>
                      <div className="flex items-center gap-0.5 flex-shrink-0 -mr-1">
                        {dl.status === 'error' && (
                          <span className="h-7 w-7 grid place-items-center" title="Failed">
                            <AlertCircle size={15} className="text-danger" />
                          </span>
                        )}
                        {busy && (
                          <button
                            onClick={() => handleCancelDownload(dl.id)}
                            className="h-7 w-7 grid place-items-center text-text-muted hover:text-danger hover:bg-danger/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger/50"
                            title="Cancel download"
                            aria-label="Cancel download"
                          >
                            <X size={15} />
                          </button>
                        )}
                        {!busy && (
                          <button
                            onClick={() => removeDownload(dl.id)}
                            className="h-7 w-7 grid place-items-center text-text-muted hover:text-text-primary hover:bg-surface-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                            title="Remove from list"
                            aria-label="Remove from list"
                          >
                            <X size={15} />
                          </button>
                        )}
                      </div>
                    </div>

                    {dl.status === 'done' && !busy ? (
                      <p className="text-xs text-text-secondary mt-0.5">
                        {dl.formatLabel}{dl.totalSize ? ` · ${dl.totalSize}` : ''}{dl.tweetCardActive ? ' · Tweet Card 9:16' : dl.gifActive ? ' · Animated GIF' : dl.isGif ? ' · MP4' : ''}
                      </p>
                    ) : (
                      <p className="text-xs text-text-muted mt-0.5">{dl.formatLabel}</p>
                    )}

                    {active && (() => {
                      const label = dl.status === 'converting' ? 'Converting'
                        : dl.status === 'subtitling' ? 'Subtitles' : 'Downloading'
                      const shown = dl.status === 'downloading' ? dlPct : dl.percent
                      const determinate = shown > 0
                      // No bar here — the banner above is the progress bar. When
                      // the phone's pull dominates (no desktop), the server's own
                      // ETA would claim seconds for a wait of minutes, so it's
                      // left out until the pull starts and has its own.
                      return (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1.5 text-xs text-text-muted font-mono">
                          <span className="text-text-secondary">{determinate ? `${label}… ${shown.toFixed(0)}%` : `${label}…`}</span>
                          {dl.totalSize && <span>{dl.totalSize}</span>}
                          {dl.speed && <span>{dl.speed}</span>}
                          {dl.eta && share < 0.5 && <span className="whitespace-nowrap">ETA {dl.eta}</span>}
                        </div>
                      )
                    })()}

                    {/* On-device processing, then the phone pulling the file. The
                        banner draws both; these lines carry the numbers. */}
                    {device ? (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1.5 text-xs text-text-muted font-mono">
                        <span className="text-text-secondary">{device.stage}{device.pct > 0 ? ` ${device.pct}%` : ''}</span>
                      </div>
                    ) : mergedPull ? (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1.5 text-xs text-text-muted font-mono">
                        <span className="text-text-secondary">{`Downloading… ${dlPct.toFixed(0)}%`}</span>
                        {saveSpeed[dl.id] && <span>{saveSpeed[dl.id]}</span>}
                        {saveEta[dl.id] && <span className="whitespace-nowrap">ETA {saveEta[dl.id]}</span>}
                      </div>
                    ) : prep !== undefined && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1.5 text-xs text-text-muted font-mono">
                        <span className="text-text-secondary">{prep >= 0 ? `Preparing… ${prep}%` : 'Preparing…'}</span>
                        {saveSpeed[dl.id] && <span>{saveSpeed[dl.id]}</span>}
                      </div>
                    )}

                    {dl.status === 'error' && dl.error && (
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <p className="text-xs text-danger">{dl.error}</p>
                        {dl.error !== 'Cancelled' && (
                          <button
                            onClick={() => setBugModal({ kind: 'bug', url: dl.url, error: dl.error })}
                            className="raised px-2 py-0.5 text-[10px] font-bold text-text-primary flex items-center gap-1 flex-shrink-0"
                          >
                            <Bug size={10} /> Report
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Action area — clear #1 blue CTA on top, aligned secondary row below */}
                {dl.status === 'done' && !device && prep === undefined && (() => {
                  const hasCardOption = Boolean(
                    dl.tweetCard && webCodecsSupported && !dl.directOnly && (fileReady[dl.id] || !dl.direct),
                  )
                  const canSwitchGifMp4 = Boolean(dl.isGif && rawFileCache.current[dl.id])
                  const hasSecondaryRow = hasCardOption || canSwitchGifMp4
                  const shareCta = isIOS()
                    ? (dl.gifActive ? 'Save GIF to Photos' : 'Save to Photos')
                    : (dl.gifActive ? 'Share GIF' : 'Share')
                  const fileCta = dl.gifActive ? 'Save GIF' : 'Save file'
                  return (
                    <div className="mt-3 space-y-2">
                      {dl.directOnly ? (
                        <div className="space-y-1.5">
                          <button
                            onClick={() => triggerFileDownload(dl.id, dl.fileName || 'download')}
                            className="w-full h-10 px-4 raised-accent text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                          >
                            Save file
                          </button>
                          <p className="text-xs text-text-muted text-center">
                            Too large for Photos — saves to Files instead
                          </p>
                        </div>
                      ) : canShare && fileReady[dl.id] ? (
                        hasSecondaryRow ? (
                          <>
                            <button
                              onClick={() => handleSaveToPhotos(dl.id, dl.fileName || 'download')}
                              className="w-full h-10 px-4 raised-accent text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                            >
                              {shareCta}
                            </button>
                            <div className="flex gap-2">
                              {dl.tweetCardActive && rawFileCache.current[dl.id] ? (
                                <button
                                  onClick={() => dl.isGif ? handleRestoreGif(dl) : handleRestoreOriginal(dl)}
                                  className="flex-1 h-9 px-3 raised text-xs font-bold flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                                >
                                  <RotateCcw size={13} />
                                  <span>{dl.isGif ? 'Back to GIF' : 'Original Video'}</span>
                                </button>
                              ) : (
                                <>
                                  {hasCardOption && (
                                    <button
                                      onClick={() => handleRenderTweetCard(dl)}
                                      className="flex-1 h-9 px-3 raised text-xs font-bold flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                                      title="Render this X post inside a 9:16 dark Tweet Card"
                                    >
                                      <RectangleVertical size={13} />
                                      <span>Tweet Card (9:16)</span>
                                    </button>
                                  )}
                                  {canSwitchGifMp4 && (
                                    <button
                                      onClick={() => dl.gifActive ? handleSwitchToMp4(dl) : handleRestoreGif(dl)}
                                      className="h-9 px-3 raised text-xs font-bold flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                                      title={dl.gifActive ? 'Switch to MP4 video instead of GIF' : 'Switch back to animated GIF'}
                                    >
                                      <span>{dl.gifActive ? 'MP4' : 'GIF'}</span>
                                    </button>
                                  )}
                                </>
                              )}
                              <button
                                onClick={() => handleDirectDownload(dl.id, dl.fileName || 'download')}
                                className="h-9 w-9 grid place-items-center raised transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                                title={fileCta}
                                aria-label={fileCta}
                              >
                                <Download size={15} />
                              </button>
                            </div>
                          </>
                        ) : (
                          <div className="flex gap-2">
                            <button
                              onClick={() => handleSaveToPhotos(dl.id, dl.fileName || 'download')}
                              className="flex-1 h-10 px-4 raised-accent text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                            >
                              {shareCta}
                            </button>
                            <button
                              onClick={() => handleDirectDownload(dl.id, dl.fileName || 'download')}
                              className="h-10 w-10 grid place-items-center raised transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                              title={fileCta}
                              aria-label={fileCta}
                            >
                              <Download size={16} />
                            </button>
                          </div>
                        )
                      ) : canShare && !fileReady[dl.id] && !dl.direct ? (
                        <button
                          onClick={() => prefetchFile(dl.id, dl.fileName || 'download')}
                          className="w-full h-10 px-4 raised text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                        >
                          Retry Prepare
                        </button>
                      ) : (
                        <>
                          <button
                            onClick={() => handleDirectDownload(dl.id, dl.fileName || 'download')}
                            className="w-full h-10 px-4 raised-accent text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                          >
                            {fileCta}
                          </button>
                          {hasSecondaryRow && (
                            <div className="flex gap-2">
                              {dl.tweetCardActive && rawFileCache.current[dl.id] ? (
                                <button
                                  onClick={() => dl.isGif ? handleRestoreGif(dl) : handleRestoreOriginal(dl)}
                                  className="flex-1 h-9 px-3 raised text-xs font-bold flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                                >
                                  <RotateCcw size={13} />
                                  <span>{dl.isGif ? 'Back to GIF' : 'Original Video'}</span>
                                </button>
                              ) : (
                                <>
                                  {hasCardOption && (
                                    <button
                                      onClick={() => handleRenderTweetCard(dl)}
                                      className="flex-1 h-9 px-3 raised text-xs font-bold flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                                      title="Render this X post inside a 9:16 dark Tweet Card"
                                    >
                                      <RectangleVertical size={13} />
                                      <span>Tweet Card (9:16)</span>
                                    </button>
                                  )}
                                  {canSwitchGifMp4 && (
                                    <button
                                      onClick={() => dl.gifActive ? handleSwitchToMp4(dl) : handleRestoreGif(dl)}
                                      className="h-9 px-3 raised text-xs font-bold flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                                      title={dl.gifActive ? 'Switch to MP4 video instead of GIF' : 'Switch back to animated GIF'}
                                    >
                                      <span>{dl.gifActive ? 'MP4' : 'GIF'}</span>
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )
                })()}
              </div>
            )})}
          </div>
          )
        })()}

        {/* Clean idle area: only local recent links once the user has history */}
        {videos.length === 0 && !loading && feed.length === 0 && recentLinks.length > 0 && (
          <div className="pt-1">
            <div className="panel p-3 space-y-2 animate-fade-in">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-[0.14em] text-text-secondary">
                  <Clock size={11} /> Recent
                </span>
                <button
                  onClick={clearRecentLinks}
                  className="text-[10px] font-bold uppercase tracking-wider text-text-muted hover:text-danger transition-colors"
                >
                  Clear
                </button>
              </div>
              <div className="space-y-1.5">
                {recentLinks.map((item) => (
                  <button
                    key={item.url}
                    onClick={() => { setUrl(item.url); fetchInfo(item.url) }}
                    className="w-full text-left inset-field px-2.5 py-2 flex items-center gap-2 hover:brightness-110 transition-all"
                    style={{ textTransform: 'none', letterSpacing: 'normal' }}
                  >
                    {item.platform && (
                      <span className="px-1.5 py-0.5 bg-accent text-white text-[9px] font-bold uppercase flex-shrink-0">
                        {item.platform}
                      </span>
                    )}
                    <span className="text-xs text-[#e5eaf3] truncate flex-1">{item.title}</span>
                    <Download size={12} className="text-[#8fa3c2] flex-shrink-0" />
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
        </>
        )}
      </main>

      {/* Clean minimal footer */}
      <footer
        className="w-full px-3 pt-1"
        style={{ paddingBottom: 'calc(0.75rem + env(safe-area-inset-bottom))' }}
      >
        <div className="toolbar flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[10px] text-text-muted">
          <button
            onClick={() => setShowShortcutModal(true)}
            className="text-text-secondary hover:text-accent transition-colors inline-flex items-center gap-1 font-semibold uppercase tracking-wider"
          >
            <Smartphone size={11} /> Install App
          </button>
          <div className="flex items-center gap-3 font-semibold uppercase tracking-wider">
            <button
              onClick={() => setBugModal({ kind: 'feature', url: url.trim() || undefined, error: error || undefined })}
              className="text-text-primary hover:text-accent transition-colors inline-flex items-center gap-1"
            >
              <Sparkles size={11} /> Ideas &amp; Bugs
            </button>
            {DESKTOP_URL && (
              <a href={DESKTOP_URL} target="_blank" rel="noopener noreferrer" className="text-text-primary hover:text-accent transition-colors">
                Desktop App
              </a>
            )}
            {SUPPORT_URL && (
              <a href={SUPPORT_URL} target="_blank" rel="noopener noreferrer" className="text-text-primary hover:text-accent transition-colors">
                Support
              </a>
            )}
            {DMCA_EMAIL && (
              <a href={`mailto:${DMCA_EMAIL}`} className="text-text-primary hover:text-accent transition-colors">
                DMCA
              </a>
            )}
          </div>
        </div>
      </footer>

      {/* Live System Status modal */}
      {showStatusModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-backdrop-in" onClick={() => setShowStatusModal(false)} />
          <div className="relative w-full max-w-sm panel p-4 space-y-3 animate-fade-in">
            <div className="flex items-center justify-between gap-2">
              <p className="pixel-head text-xs font-bold uppercase tracking-[0.2em] flex items-center gap-1.5">
                <Activity size={14} /> System Status
              </p>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={refreshSystemStatus}
                  disabled={statusLoading}
                  className="h-7 w-7 grid place-items-center raised text-text-primary"
                  title="Refresh status"
                  aria-label="Refresh status"
                >
                  <RefreshCw size={12} className={statusLoading ? 'animate-spin' : ''} />
                </button>
                <button
                  onClick={() => setShowStatusModal(false)}
                  className="h-7 w-7 grid place-items-center raised text-text-primary"
                  aria-label="Close"
                >
                  <X size={13} />
                </button>
              </div>
            </div>

            {sysStatus?.maintenanceMessage && (
              <div className="bg-surface-2/80 border border-subtle p-2.5 text-xs text-danger font-semibold">
                {sysStatus.maintenanceMessage}
              </div>
            )}

            <div className="inset-field p-2.5 space-y-2 text-xs">
              {([
                ['Download Engine', sysStatus?.services.downloads ?? 'operational'],
                ['Photo Engine', sysStatus?.services.photos ?? 'operational'],
                ['YouTube', sysStatus?.services.youtube ?? 'operational'],
                ['X / Twitter', sysStatus?.services.x ?? 'operational'],
                ['Instagram', sysStatus?.services.instagram ?? 'operational'],
                ['TikTok', sysStatus?.services.tiktok ?? 'operational'],
                ['On-Device Encoder', webCodecsSupported ? 'operational' : 'busy'],
              ] as const).map(([label, state]) => {
                const isEncoderFallback = label === 'On-Device Encoder' && !webCodecsSupported
                const badgeText = isEncoderFallback
                  ? 'Direct mode'
                  : state === 'operational'
                    ? 'Operational'
                    : state === 'busy'
                      ? 'High load'
                      : state === 'degraded'
                        ? 'Degraded'
                        : state === 'maintenance'
                          ? 'Maintenance'
                          : 'Offline'
                const dotColor = isEncoderFallback
                  ? 'bg-[#6ca0de]'
                  : state === 'operational'
                    ? 'bg-[#2fb344]'
                    : state === 'busy' || state === 'degraded'
                      ? 'bg-[#eab308]'
                      : 'bg-[#e0525e]'
                return (
                  <div key={label} className="flex items-center justify-between gap-2 text-[#dfe5f0]">
                    <span>{label}</span>
                    <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider">
                      <span className={`inline-block h-2 w-2 ${dotColor}`} />
                      {badgeText}
                    </span>
                  </div>
                )
              })}
            </div>

            <div className="flex items-center justify-between text-[10px] text-text-muted">
              <span>Live check · auto-refreshes every 60s</span>
              <button
                onClick={() => { setShowStatusModal(false); setBugModal({ kind: 'bug' }) }}
                className="text-text-primary hover:text-accent font-bold uppercase tracking-wider"
              >
                Report issue →
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Clean 2-line Add to Home Screen sheet */}
      {showShortcutModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-backdrop-in" onClick={() => setShowShortcutModal(false)} />
          <div className="relative w-full max-w-sm panel p-4 space-y-3.5 animate-fade-in">
            <div className="flex items-center justify-between">
              <p className="pixel-head text-xs font-bold uppercase tracking-[0.2em]">Install App</p>
              <button
                onClick={() => setShowShortcutModal(false)}
                className="h-7 w-7 grid place-items-center raised text-text-primary"
                aria-label="Close"
              >
                <X size={13} />
              </button>
            </div>
            <div className="settings-group p-3 space-y-2 text-xs text-text-primary leading-relaxed">
              <p>
                <span className="font-bold">1.</span> In Safari, tap the <span className="font-bold">Share</span> button.
              </p>
              <p>
                <span className="font-bold">2.</span> Tap <span className="font-bold">Add to Home Screen</span> for 1-tap access.
              </p>
            </div>
            <button
              onClick={() => setShowShortcutModal(false)}
              className="w-full h-9 raised-accent text-xs"
            >
              Got it
            </button>
          </div>
        </div>
      )}

      {bugModal && (
        <BugReportModal
          initialKind={bugModal.kind}
          initialUrl={bugModal.url}
          initialError={bugModal.error}
          webCodecsSupported={webCodecsSupported}
          onClose={() => setBugModal(null)}
        />
      )}
      </div>

    </div>
  )
}
