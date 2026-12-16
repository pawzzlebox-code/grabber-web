// Per-IP sliding-window rate limiter, active concurrency tracker (BUG-09),
// IPv6 /64 bucket canonicalization (HIGH-06), client IP extraction, and
// fallback proxy pool rotation (Phase 3A/3B).

import net from 'net'
import type { NextRequest } from 'next/server'
import { parseIpv6Groups } from './security.ts'

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  retryAfterSec: number
}

/**
 * Canonicalize a client IP into a rate-limit / concurrency bucket key (HIGH-06):
 *   - IPv4 (and ::ffff:a.b.c.d IPv4-mapped IPv6) -> exact IPv4 `a.b.c.d`
 *   - IPv6 -> `/64` subscriber prefix `xxxx:xxxx:xxxx:xxxx::/64` so single-VPS or
 *     ISP `/64` rotation cannot bypass per-IP quotas or evict the LRU limiter map.
 */
export function rateLimitBucketKey(rawIp: string): string {
  const cleaned = (rawIp || '').trim().replace(/^\[|\]$/g, '').split('%')[0]
  if (!cleaned) return '127.0.0.1'

  const v4Mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(cleaned)
  if (v4Mapped && net.isIP(v4Mapped[1]) === 4) {
    return v4Mapped[1]
  }

  const fam = net.isIP(cleaned)
  if (fam === 4) return cleaned
  if (fam === 6) {
    const g = parseIpv6Groups(cleaned)
    if (g) {
      // IPv4-mapped hex form (e.g. ::ffff:cb00:7105)
      if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
        return `${(g[6] >>> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >>> 8) & 0xff}.${g[7] & 0xff}`
      }
      return `${g[0].toString(16)}:${g[1].toString(16)}:${g[2].toString(16)}:${g[3].toString(16)}::/64`
    }
  }
  return cleaned.toLowerCase()
}

function normalizeLimiterKey(key: string): string {
  const raw = (key || '').trim()
  if (!raw) return '127.0.0.1'
  // Support namespace-prefixed keys like `verify:<ip>` while still canonicalizing IPv6 /64
  const prefixMatch = /^([a-z_]+):(.+)$/i.exec(raw)
  if (prefixMatch && (net.isIP(prefixMatch[2].replace(/^\[|\]$/g, '').split('%')[0]) !== 0)) {
    return `${prefixMatch[1].toLowerCase()}:${rateLimitBucketKey(prefixMatch[2])}`
  }
  return rateLimitBucketKey(raw)
}

/**
 * Bounded per-IP (/32 IPv4, /64 IPv6) sliding-window limiter. Caps tracked
 * buckets so an IP-spray flood cannot OOM Node.js.
 */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>()
  private readonly maxRequests: number
  private readonly windowMs: number
  private readonly maxKeys: number

  constructor(opts: { maxRequests: number; windowMs: number; maxKeys?: number }) {
    this.maxRequests = Math.max(1, opts.maxRequests)
    this.windowMs = Math.max(1000, opts.windowMs)
    this.maxKeys = Math.max(100, opts.maxKeys ?? 10_000)
  }

  check(rawKey: string, now = Date.now()): RateLimitResult {
    const key = normalizeLimiterKey(rawKey)
    const cutoff = now - this.windowMs
    const existing = this.hits.get(key)
    const timestamps = existing ? existing.filter(ts => ts > cutoff) : []

    if (timestamps.length >= this.maxRequests) {
      this.hits.set(key, timestamps)
      const oldest = timestamps[0]
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000))
      return { allowed: false, remaining: 0, retryAfterSec }
    }

    timestamps.push(now)
    // Refresh insertion order for LRU eviction if maxKeys is hit
    this.hits.delete(key)
    this.hits.set(key, timestamps)
    while (this.hits.size > this.maxKeys) {
      const oldestKey = this.hits.keys().next().value
      if (oldestKey === undefined) break
      this.hits.delete(oldestKey)
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - timestamps.length),
      retryAfterSec: 0,
    }
  }

  prune(now = Date.now()): number {
    const cutoff = now - this.windowMs
    let removed = 0
    for (const [k, list] of this.hits) {
      const live = list.filter(ts => ts > cutoff)
      if (live.length === 0) {
        this.hits.delete(k)
        removed++
      } else {
        this.hits.set(k, live)
      }
    }
    return removed
  }

  get size(): number {
    return this.hits.size
  }

  clear(): void {
    this.hits.clear()
  }
}

/**
 * Tracks active jobs per IP (/32 IPv4, /64 IPv6) so one visitor cannot monopolize
 * worker slots. Idempotent release by jobId ensures a job never leaks or double-decrements.
 */
export class ConcurrencyTracker {
  private readonly activeByIp = new Map<string, Set<string>>()
  private readonly ipByJob = new Map<string, string>()
  private readonly maxPerIp: number

  constructor(maxPerIp: number) {
    this.maxPerIp = Math.max(1, maxPerIp)
  }

  tryAcquire(rawIp: string, jobId: string): boolean {
    const ip = rateLimitBucketKey(rawIp)
    let set = this.activeByIp.get(ip)
    if (set && set.size >= this.maxPerIp) {
      return false
    }
    if (!set) {
      set = new Set()
      this.activeByIp.set(ip, set)
    }
    set.add(jobId)
    this.ipByJob.set(jobId, ip)
    return true
  }

  release(jobId: string): void {
    const ip = this.ipByJob.get(jobId)
    if (!ip) return
    this.ipByJob.delete(jobId)
    const set = this.activeByIp.get(ip)
    if (!set) return
    set.delete(jobId)
    if (set.size === 0) this.activeByIp.delete(ip)
  }

  activeFor(rawIp: string): number {
    return this.activeByIp.get(rateLimitBucketKey(rawIp))?.size ?? 0
  }

  get totalActive(): number {
    return this.ipByJob.size
  }

  clear(): void {
    this.activeByIp.clear()
    this.ipByJob.clear()
  }
}

/**
 * Extract the real client IP from incoming request headers.
 * Prefers CF-Connecting-IP (sanitized by Caddy trusted_proxies), then first
 * X-Forwarded-For hop, then X-Real-IP.
 */
export function clientIpFrom(req: Pick<NextRequest, 'headers'>): string {
  const cf = req.headers.get('cf-connecting-ip')?.trim()
  if (cf) return cf
  const xff = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  if (xff) return xff
  const realIp = req.headers.get('x-real-ip')?.trim()
  if (realIp) return realIp
  return '127.0.0.1'
}

// --- Preconfigured public limiters ---
const INFO_PER_MIN = parseInt(process.env.RATE_LIMIT_INFO_PER_MIN || '40', 10)
const DOWNLOAD_PER_10MIN = parseInt(process.env.RATE_LIMIT_DOWNLOAD_PER_10MIN || '30', 10)
const CANCEL_PER_MIN = parseInt(process.env.RATE_LIMIT_CANCEL_PER_MIN || '10', 10)
const STREAM_PER_MIN = parseInt(process.env.RATE_LIMIT_STREAM_PER_MIN || '30', 10)
const MAX_CONCURRENT_PER_IP = parseInt(process.env.MAX_CONCURRENT_PER_IP || '4', 10)

export const infoLimiter = new SlidingWindowLimiter({ maxRequests: INFO_PER_MIN, windowMs: 60 * 1000 })
export const downloadLimiter = new SlidingWindowLimiter({ maxRequests: DOWNLOAD_PER_10MIN, windowMs: 10 * 60 * 1000 })
export const cancelLimiter = new SlidingWindowLimiter({ maxRequests: CANCEL_PER_MIN, windowMs: 60 * 1000 })
export const streamLimiter = new SlidingWindowLimiter({ maxRequests: STREAM_PER_MIN, windowMs: 60 * 1000 })
export const ipConcurrency = new ConcurrencyTracker(MAX_CONCURRENT_PER_IP)

const limiterSweep = setInterval(() => {
  infoLimiter.prune()
  downloadLimiter.prune()
  cancelLimiter.prune()
  streamLimiter.prune()
}, 5 * 60 * 1000)
limiterSweep.unref?.()

// --- Outbound fallback proxy pool (Phase 3B) ---
let proxyCursor = 0

export function fallbackProxyPool(): string[] {
  const raw = (process.env.FALLBACK_PROXY_URLS || '').trim()
  if (!raw) return []
  return raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
}

/** Round-robin next fallback proxy URL (undefined if none configured). */
export function pickFallbackProxy(exclude?: string): string | undefined {
  const pool = fallbackProxyPool()
  if (pool.length === 0) return undefined
  for (let i = 0; i < pool.length; i++) {
    const candidate = pool[proxyCursor % pool.length]
    proxyCursor = (proxyCursor + 1) % pool.length
    if (candidate !== exclude) return candidate
  }
  return undefined
}

/** Strip credentials from a proxy URL before logging. */
export function redactProxyUrl(proxyUrl?: string): string {
  if (!proxyUrl) return 'none'
  try {
    const u = new URL(proxyUrl)
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`
  } catch {
    return '[configured]'
  }
}
