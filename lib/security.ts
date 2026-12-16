// Shared security primitives for the public Grabber web API:
//   - Strict URL & SSRF validation (http/https only, DNS + private/tailnet/metadata IP blocking)
//   - Safe formatId whitelist (blocks yt-dlp CLI/selector abuse)
//   - Strict CORS allowlist (never Access-Control-Allow-Origin: *)
//   - Public error sanitization (strips /tmp paths, tracebacks, personal-setup hints)
//   - Loopback-only guard for internal health checks

import dns from 'dns/promises'
import net from 'net'
import crypto from 'crypto'
import type { NextRequest } from 'next/server'

const MAX_URL_LENGTH = 2048

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
])

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.ts.net', // never allow probing Tailnet MagicDNS names
]

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null
    const octet = Number(p)
    if (octet < 0 || octet > 255) return null
    n = (n * 256) + octet
  }
  return n >>> 0
}

function inIpv4Cidr(ipInt: number, base: string, prefixLen: number): boolean {
  const baseInt = ipv4ToInt(base)
  if (baseInt === null) return false
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0
  return ((ipInt & mask) >>> 0) === ((baseInt & mask) >>> 0)
}

/** Expand an IPv6 address into 8 16-bit groups, or return null if invalid. */
function parseIpv6Groups(raw: string): number[] | null {
  const ip = raw.toLowerCase().split('%')[0]
  if (!ip) return null

  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1)
  let normalized = ip
  const lastColon = ip.lastIndexOf(':')
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4ToInt(ip.slice(lastColon + 1))
    if (v4 === null) return null
    const hi = ((v4 >>> 16) & 0xffff).toString(16)
    const lo = (v4 & 0xffff).toString(16)
    normalized = `${ip.slice(0, lastColon)}:${hi}:${lo}`
  }

  const halves = normalized.split('::')
  if (halves.length > 2) return null

  const parsePart = (part: string): number[] | null => {
    if (!part) return []
    const segs = part.split(':')
    const out: number[] = []
    for (const s of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(s)) return null
      out.push(parseInt(s, 16))
    }
    return out
  }

  const left = parsePart(halves[0])
  const right = halves.length === 2 ? parsePart(halves[1]) : []
  if (!left || !right) return null

  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function groupsToIpv4(g6: number, g7: number): string {
  return `${(g6 >>> 8) & 0xff}.${g6 & 0xff}.${(g7 >>> 8) & 0xff}.${g7 & 0xff}`
}

/**
 * Returns true if an IPv4 or IPv6 address is non-public (loopback, RFC1918,
 * CGNAT/Tailscale, link-local/cloud metadata, ULA, multicast, reserved, or
 * unparseable). Fails closed.
 */
export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0]
  const family = net.isIP(ip)
  if (family === 4) {
    const n = ipv4ToInt(ip)
    if (n === null) return true
    return (
      inIpv4Cidr(n, '0.0.0.0', 8) ||        // "this" network
      inIpv4Cidr(n, '10.0.0.0', 8) ||       // RFC1918
      inIpv4Cidr(n, '100.64.0.0', 10) ||    // CGNAT & Tailscale
      inIpv4Cidr(n, '127.0.0.0', 8) ||      // loopback
      inIpv4Cidr(n, '169.254.0.0', 16) ||   // link-local & cloud metadata
      inIpv4Cidr(n, '172.16.0.0', 12) ||    // RFC1918
      inIpv4Cidr(n, '192.0.0.0', 24) ||     // IETF protocol assignments
      inIpv4Cidr(n, '192.0.2.0', 24) ||     // TEST-NET-1
      inIpv4Cidr(n, '192.168.0.0', 16) ||   // RFC1918
      inIpv4Cidr(n, '198.18.0.0', 15) ||    // benchmarking
      inIpv4Cidr(n, '198.51.100.0', 24) ||  // TEST-NET-2
      inIpv4Cidr(n, '203.0.113.0', 24) ||   // TEST-NET-3
      inIpv4Cidr(n, '224.0.0.0', 4) ||      // multicast
      inIpv4Cidr(n, '240.0.0.0', 4)         // reserved + broadcast
    )
  }

  if (family === 6) {
    const g = parseIpv6Groups(ip)
    if (!g) return true
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
    // :: and ::1
    if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true
    // IPv4-mapped ::ffff:0:0/96
    if (allZeroPrefix && g[5] === 0xffff) return isBlockedIp(groupsToIpv4(g[6], g[7]))
    // IPv4-compatible ::/96
    if (allZeroPrefix && g[5] === 0) return isBlockedIp(groupsToIpv4(g[6], g[7]))
    // NAT64 well-known prefix 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isBlockedIp(groupsToIpv4(g[6], g[7]))
    }
    // 6to4 2002::/16 (embeds IPv4 in groups 1..2)
    if (g[0] === 0x2002) return isBlockedIp(groupsToIpv4(g[1], g[2]))
    // Unique local fc00::/7 (includes Tailscale fd7a:115c:a1e0::/48)
    if ((g[0] & 0xfe00) === 0xfc00) return true
    // Link-local fe80::/10
    if ((g[0] & 0xffc0) === 0xfe80) return true
    // Site-local fec0::/10
    if ((g[0] & 0xffc0) === 0xfec0) return true
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return true
    // Documentation 2001:db8::/32
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true
    // Discard-only 100::/64
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true
    return false
  }

  return true
}

export type DnsResolver = (hostname: string) => Promise<Array<{ address: string }>>

const defaultResolver: DnsResolver = (hostname) =>
  dns.lookup(hostname, { all: true, verbatim: true })

export interface UrlValidationResult {
  ok: true
  url: string
  parsed: URL
}

export interface UrlValidationError {
  ok: false
  error: string
}

/**
 * Validates that a user-supplied URL is a safe, public http(s) URL:
 *   - Blocks CLI flag injection (leading '-', control chars)
 *   - Blocks non-http(s) schemes (file://, javascript:, ftp:, etc.)
 *   - Blocks embedded credentials (user:pass@host)
 *   - Blocks private/loopback/link-local/metadata/Tailscale IPs and hostnames
 *   - Resolves DNS and rejects if ANY resolved record points to a blocked IP
 */
export async function validatePublicUrl(
  raw: unknown,
  opts?: { resolveDns?: boolean; resolver?: DnsResolver },
): Promise<UrlValidationResult | UrlValidationError> {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'URL must be a string.' }
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, error: 'Missing URL.' }
  }
  if (trimmed.length > MAX_URL_LENGTH) {
    return { ok: false, error: 'URL is too long.' }
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed) || trimmed.startsWith('-')) {
    return { ok: false, error: 'Invalid URL.' }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'Invalid URL format.' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// URLs are supported.' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URLs with embedded credentials are not allowed.' }
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) {
    return { ok: false, error: 'Invalid URL host.' }
  }
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOST_SUFFIXES.some(s => host.endsWith(s))) {
    return { ok: false, error: 'This URL host is not allowed.' }
  }

  const bareHost = host.replace(/^\[|\]$/g, '')
  if (net.isIP(bareHost)) {
    if (isBlockedIp(bareHost)) {
      return { ok: false, error: 'Private or local network addresses are not allowed.' }
    }
    return { ok: true, url: parsed.toString(), parsed }
  }

  if (opts?.resolveDns !== false) {
    const resolver = opts?.resolver || defaultResolver
    let records: Array<{ address: string }>
    try {
      records = await resolver(bareHost)
    } catch {
      return { ok: false, error: 'Could not resolve the URL host.' }
    }
    if (!records || records.length === 0) {
      return { ok: false, error: 'Could not resolve the URL host.' }
    }
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        return { ok: false, error: 'Private or local network addresses are not allowed.' }
      }
    }
  }

  return { ok: true, url: parsed.toString(), parsed }
}

/** Validate optional Referer header value using the same public-URL rules. */
export async function validateOptionalReferer(
  raw: unknown,
  opts?: { resolveDns?: boolean; resolver?: DnsResolver },
): Promise<{ ok: true; referer?: string } | { ok: false; error: string }> {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, referer: undefined }
  }
  const res = await validatePublicUrl(raw, opts)
  if (!res.ok) return { ok: false, error: `Invalid referer: ${res.error}` }
  return { ok: true, referer: res.url }
}

const SAFE_FORMAT_PATTERNS: RegExp[] = [
  /^(?:b|ba|best|bestaudio)$/,
  /^bestvideo\*?\+bestaudio\/best$/,
  /^bv\*\+ba\/b$/,
  /^b\[height<=\d{3,4}\]$/,
  /^bestvideo\[height<=\d{3,4}\]\+bestaudio\/best\[height<=\d{3,4}\]$/,
  // Simple single or merged format IDs (e.g. "137+bestaudio", "hls-720"). Never starts with '-'.
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,23}(?:\+[a-zA-Z0-9][a-zA-Z0-9._-]{0,23})?$/,
]

/**
 * Whitelist validation for yt-dlp formatId selectors. Prevents passing CLI flags
 * or arbitrary selector expressions through /api/download.
 */
export function validateFormatId(raw: unknown): { ok: true; formatId?: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, formatId: undefined }
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Invalid formatId.' }
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 80 || trimmed.startsWith('-') || /\s/.test(trimmed)) {
    return { ok: false, error: 'Invalid formatId.' }
  }
  if (!SAFE_FORMAT_PATTERNS.some(re => re.test(trimmed))) {
    return { ok: false, error: 'Unsupported formatId.' }
  }
  return { ok: true, formatId: trimmed }
}

/** Allowed browser origins for CORS (comma-separated in PUBLIC_ORIGIN). */
export function allowedOrigins(): Set<string> {
  const raw = (process.env.PUBLIC_ORIGIN || '').trim()
  const out = new Set<string>()
  if (raw) {
    for (const part of raw.split(',')) {
      const cleaned = part.trim().replace(/\/+$/, '')
      if (cleaned) out.add(cleaned)
    }
  } else if (process.env.NODE_ENV !== 'production') {
    out.add('http://localhost:3000')
    out.add('http://127.0.0.1:3000')
  }
  return out
}

export function isAllowedOrigin(origin: string | null | undefined): boolean {
  if (!origin) return true // same-origin / non-CORS requests have no Origin header
  const normalized = origin.trim().replace(/\/+$/, '')
  return allowedOrigins().has(normalized)
}

/**
 * Returns strict CORS headers when the request's Origin is explicitly allowed.
 * Never returns `Access-Control-Allow-Origin: *`.
 */
export function corsHeadersFor(
  origin: string | null | undefined,
  methods = 'GET, POST, DELETE, OPTIONS',
): Record<string, string> {
  if (!origin) return {}
  const normalized = origin.trim().replace(/\/+$/, '')
  if (!allowedOrigins().has(normalized)) return {}
  return {
    'Access-Control-Allow-Origin': normalized,
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': 'Content-Type, x-turnstile-token',
    'Access-Control-Expose-Headers': 'x-grabber-verified',
    'Access-Control-Allow-Credentials': 'true',
    'Vary': 'Origin',
  }
}

/**
 * Strip internal filesystem paths, Python tracebacks, CLI guidance, and
 * personal-setup references before sending an error message to public clients.
 */
export function sanitizePublicError(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : (raw instanceof Error ? raw.message : '')
  if (!text) return 'Something went wrong. Please try again.'

  // Keep only the most informative line (drop Python tracebacks)
  const withoutTrace = text.split(/Traceback \(most recent call last\):/i)[0]
  const lines = withoutTrace.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const picked = lines.filter(l => /ERROR:/i.test(l)).pop() || lines[lines.length - 1] || text

  const lower = picked.toLowerCase()
  if (/sign in to confirm you.?re not a bot/.test(lower)) {
    return 'This video is temporarily rate-limited upstream. Please try again in a moment.'
  }
  if (/login required|you need to log in|requires authentication|private video|members-only|account is private/.test(lower)) {
    return 'This content is private or requires a login and cannot be downloaded.'
  }
  if (/unsupported url/.test(lower)) {
    return 'This URL is not supported.'
  }
  if (/not available in your country|geo.?restrict/.test(lower)) {
    return 'This video is geo-restricted and not available from this server.'
  }
  if (/video unavailable|has been removed|does not exist|404/.test(lower)) {
    return 'This video is unavailable or has been removed.'
  }
  if (/skip desktop|datacenter ip/.test(lower)) {
    return 'Download stalled upstream. Please try again or pick a lower quality.'
  }

  let cleaned = picked
    .replace(/^ERROR:\s*(?:\[[^\]]+\]\s*[^:]+:\s*)?/i, '')
    .replace(/\s*Use --cookies[\s\S]*$/i, '')
    .replace(/\s*See https?:\/\/\S+[\s\S]*$/i, '')
    .replace(/(?:\/[a-zA-Z0-9._-]+){2,}/g, '[path]')
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '[path]')
    .replace(/Turn off Skip Desktop[^.]*\.?/gi, '')
    .replace(/Try without Skip Desktop\.?/gi, '')
    .trim()

  if (!cleaned || cleaned.length < 3) {
    return 'Download failed. Please check the URL and try again.'
  }
  if (cleaned.length > 220) {
    cleaned = cleaned.slice(0, 217) + '...'
  }
  return cleaned
}

/**
 * Loopback-only guard for /api/internal/health.
 *
 * Allows:
 *   1. Requests carrying a matching `x-internal-token` when INTERNAL_HEALTH_TOKEN is configured, OR
 *   2. Direct loopback requests (Host is localhost/127.0.0.1/[::1]) with NO reverse-proxy
 *      forwarding headers (CF-Connecting-IP, X-Forwarded-For, X-Real-IP, Forwarded).
 */
function isLoopbackOrDockerBridgeIp(raw: string): boolean {
  const ip = raw.trim().toLowerCase().replace(/^::ffff:/, '')
  if (ip === '127.0.0.1' || ip === '::1') return true
  // Docker default/compose bridge subnet (172.16.0.0/12) when hitting host-bound 127.0.0.1:3000
  const m = /^172\.(\d+)\.\d+\.\d+$/.exec(ip)
  if (m) {
    const second = Number(m[1])
    if (second >= 16 && second <= 31) return true
  }
  return false
}

export function isInternalHealthAuthorized(req: Pick<NextRequest, 'headers'>): boolean {
  const expectedToken = (process.env.INTERNAL_HEALTH_TOKEN || '').trim()
  const providedToken = (req.headers.get('x-internal-token') || '').trim()
  if (expectedToken && providedToken) {
    const a = Buffer.from(expectedToken, 'utf-8')
    const b = Buffer.from(providedToken, 'utf-8')
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true
  }

  // Reject anything that passed through Cloudflare / Nginx / Caddy / any external proxy
  if (
    req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-real-ip') ||
    req.headers.get('forwarded')
  ) {
    return false
  }

  // Next.js standalone server populates x-forwarded-for with the socket peer IP
  // even on direct localhost/Docker-bridge connections. Reject any multi-hop chain
  // or non-loopback/non-bridge IP.
  const xff = (req.headers.get('x-forwarded-for') || '').trim()
  if (xff) {
    if (xff.includes(',') || !isLoopbackOrDockerBridgeIp(xff)) {
      return false
    }
  }

  const rawHost = (req.headers.get('host') || '').trim().toLowerCase()
  const host = rawHost.startsWith('[')
    ? rawHost.slice(0, rawHost.indexOf(']') + 1)
    : rawHost.split(':')[0]
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
}
