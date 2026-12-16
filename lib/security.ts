// Shared security primitives for the public Grabber web API:
//   - Strict URL & SSRF validation (http/https only, DNS + private/tailnet/metadata/self-IP blocking)
//   - Safe formatId whitelist (blocks yt-dlp CLI/selector abuse)
//   - Strict CORS allowlist (never Access-Control-Allow-Origin: *)
//   - Allowlist-only public error sanitization (zero raw stderr / tool / path disclosure)
//   - UUIDv4 & realpath containment guards (blocks symlink/traversal escape)
//   - Loopback-only guard for internal health checks

import dns from 'dns/promises'
import fs from 'fs'
import net from 'net'
import path from 'path'
import crypto from 'crypto'
import type { NextRequest } from 'next/server'

const MAX_URL_LENGTH = 2048

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const MEDIA_RESPONSE_SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Cross-Origin-Resource-Policy': 'same-origin',
}

const DEFAULT_SAFE_MEDIA_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4a', '.mp3'])

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  'bgutil-pot',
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
  if (baseInt === null || prefixLen < 0 || prefixLen > 32) return false
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0
  return ((ipInt & mask) >>> 0) === ((baseInt & mask) >>> 0)
}

/** Expand an IPv6 address into 8 16-bit groups, or return null if invalid. */
export function parseIpv6Groups(raw: string): number[] | null {
  const ip = raw.trim().replace(/^\[|\]$/g, '').toLowerCase().split('%')[0]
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

function inIpv6Cidr(groups: number[], baseGroups: number[], prefixLen: number): boolean {
  if (prefixLen < 0 || prefixLen > 128) return false
  let rem = prefixLen
  for (let i = 0; i < 8 && rem > 0; i++) {
    const bits = Math.min(16, rem)
    const mask = bits === 16 ? 0xffff : ((0xffff << (16 - bits)) & 0xffff)
    if ((groups[i] & mask) !== (baseGroups[i] & mask)) return false
    rem -= bits
  }
  return true
}

function groupsToIpv4(g6: number, g7: number): string {
  return `${(g6 >>> 8) & 0xff}.${g6 & 0xff}.${(g7 >>> 8) & 0xff}.${g7 & 0xff}`
}

interface SelfBlockedSpec {
  v4: Array<{ base: string; prefix: number }>
  v6: Array<{ groups: number[]; prefix: number }>
}

let cachedSelfEnvKey = ''
let cachedSelfSpec: SelfBlockedSpec = { v4: [], v6: [] }

function getSelfBlockedSpec(): SelfBlockedSpec {
  const envKey = [
    process.env.SELF_IPV4 || '',
    process.env.SELF_IP_CIDRS || '',
    process.env.IPV6_ROTATE_PREFIX || '',
    process.env.DOCKER_IPV6_SUBNET || '',
    process.env.DOCKER_WEB_IPV6 || '',
    process.env.DOCKER_CADDY_IPV6 || '',
  ].join('|')

  if (envKey === cachedSelfEnvKey) return cachedSelfSpec

  const v4: Array<{ base: string; prefix: number }> = []
  const v6: Array<{ groups: number[]; prefix: number }> = []

  const tokens = envKey
    .split(/[|,]/)
    .map(s => s.trim())
    .filter(Boolean)

  for (const tok of tokens) {
    const slash = tok.indexOf('/')
    const addrPart = (slash === -1 ? tok : tok.slice(0, slash)).trim().replace(/^\[|\]$/g, '')
    const fam = net.isIP(addrPart)
    if (fam === 4) {
      const prefix = slash === -1 ? 32 : parseInt(tok.slice(slash + 1), 10)
      if (Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
        v4.push({ base: addrPart, prefix })
      }
    } else if (fam === 6) {
      const groups = parseIpv6Groups(addrPart)
      const prefix = slash === -1 ? 128 : parseInt(tok.slice(slash + 1), 10)
      if (groups && Number.isInteger(prefix) && prefix >= 0 && prefix <= 128) {
        v6.push({ groups, prefix })
      }
    }
  }

  cachedSelfEnvKey = envKey
  cachedSelfSpec = { v4, v6 }
  return cachedSelfSpec
}

/**
 * Returns true if an IPv4 or IPv6 address is non-public (loopback, RFC1918,
 * CGNAT/Tailscale, link-local/cloud metadata, ULA, Teredo, SIIT, local NAT64,
 * multicast, reserved, configured self-IPs/subnets, or unparseable). Fails closed.
 */
export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0]
  const family = net.isIP(ip)
  if (family === 4) {
    const n = ipv4ToInt(ip)
    if (n === null) return true
    if (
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
    ) {
      return true
    }
    const self = getSelfBlockedSpec()
    for (const item of self.v4) {
      if (inIpv4Cidr(n, item.base, item.prefix)) return true
    }
    return false
  }

  if (family === 6) {
    const g = parseIpv6Groups(ip)
    if (!g) return true
    const allZero4 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0
    const allZeroPrefix = allZero4 && g[4] === 0
    // :: and ::1
    if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true
    // IPv4-mapped ::ffff:0:0/96
    if (allZeroPrefix && g[5] === 0xffff) return isBlockedIp(groupsToIpv4(g[6], g[7]))
    // SIIT IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
    if (allZero4 && g[4] === 0xffff && g[5] === 0) return isBlockedIp(groupsToIpv4(g[6], g[7]))
    // IPv4-compatible ::/96
    if (allZeroPrefix && g[5] === 0) return isBlockedIp(groupsToIpv4(g[6], g[7]))
    // NAT64 well-known prefix 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isBlockedIp(groupsToIpv4(g[6], g[7]))
    }
    // RFC 8215 local-use NAT64 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true
    // 6to4 2002::/16 (embeds IPv4 in groups 1..2)
    if (g[0] === 0x2002) return isBlockedIp(groupsToIpv4(g[1], g[2]))
    // Teredo 2001:0000::/32 (encapsulates XOR'd IPv4 endpoints)
    if (g[0] === 0x2001 && g[1] === 0x0000) return true
    // Benchmarking 2001:2::/48
    if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0) return true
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

    const self = getSelfBlockedSpec()
    for (const item of self.v6) {
      if (inIpv6Cidr(g, item.groups, item.prefix)) return true
    }
    return false
  }

  return true
}

export type DnsResolver = (hostname: string) => Promise<Array<{ address: string }>>

const defaultResolver: DnsResolver = (hostname) =>
  dns.lookup(hostname, { all: true, verbatim: true })

export interface VerifiedAddress {
  address: string
  family: 4 | 6
}

export interface UrlValidationResult {
  ok: true
  url: string
  parsed: URL
  addresses?: VerifiedAddress[]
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
 *   - Blocks private/loopback/link-local/metadata/Tailscale/self IPs and hostnames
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
  const literalFamily = net.isIP(bareHost)
  if (literalFamily === 4 || literalFamily === 6) {
    if (isBlockedIp(bareHost)) {
      return { ok: false, error: 'Private or local network addresses are not allowed.' }
    }
    return {
      ok: true,
      url: parsed.toString(),
      parsed,
      addresses: [{ address: bareHost, family: literalFamily }],
    }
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
    const verified: VerifiedAddress[] = []
    for (const rec of records) {
      const addr = (rec?.address || '').trim()
      if (isBlockedIp(addr)) {
        return { ok: false, error: 'Private or local network addresses are not allowed.' }
      }
      const fam = net.isIP(addr)
      if (fam === 4 || fam === 6) {
        verified.push({ address: addr, family: fam })
      }
    }
    if (verified.length === 0) {
      return { ok: false, error: 'Could not resolve the URL host.' }
    }
    return { ok: true, url: parsed.toString(), parsed, addresses: verified }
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

/** Strict UUIDv4 validator for dynamic `[id]` job routes and temp cleanup. */
export function isUuidV4(raw: unknown): raw is string {
  return typeof raw === 'string' && UUID_V4_RE.test(raw.trim())
}

/**
 * Verifies that `candidatePath` exists, is a regular non-symlink file, and its
 * resolved canonical `realpathSync` resides strictly inside `parentDir`.
 */
export function isContainedRegularFile(candidatePath: string, parentDir: string): boolean {
  try {
    if (!candidatePath || !parentDir) return false
    const lstat = fs.lstatSync(candidatePath)
    if (lstat.isSymbolicLink() || !lstat.isFile()) return false
    const realCandidate = fs.realpathSync(candidatePath)
    const realParent = fs.realpathSync(parentDir)
    const prefix = realParent.endsWith(path.sep) ? realParent : realParent + path.sep
    if (process.platform === 'win32') {
      return realCandidate.toLowerCase().startsWith(prefix.toLowerCase())
    }
    return realCandidate.startsWith(prefix)
  } catch {
    return false
  }
}

/**
 * Sanitize user-supplied download filenames to prevent Reflected File Download
 * (`?filename=Update.exe`) and header injection. Enforces a safe media extension.
 */
export function sanitizeMediaDownloadFilename(
  rawName: unknown,
  allowedExts: Set<string> = DEFAULT_SAFE_MEDIA_EXTS,
  defaultExt = '.mp4',
): { safeName: string; asciiName: string } {
  const input = typeof rawName === 'string' ? rawName.trim().slice(0, 180) : ''
  const baseOnly = path.basename(input.replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '')
  const rawExt = path.extname(baseOnly).toLowerCase()
  const ext = allowedExts.has(rawExt) ? rawExt : defaultExt
  const stemRaw = rawExt ? baseOnly.slice(0, -rawExt.length) : baseOnly
  const cleanStem = stemRaw.replace(/[<>:"/\\|?*]+/g, '_').replace(/^\.+|\.+$/g, '').trim().slice(0, 140) || 'video'
  const safeName = `${cleanStem}${ext}`
  const asciiName = safeName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\;]/g, '_')
  return { safeName, asciiName }
}

/** Strip ASCII control characters from client-submitted metadata/feedback strings. */
export function stripControlChars(raw: string, allowNewlines = false): string {
  if (!raw) return ''
  return allowNewlines
    ? raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    : raw.replace(/[\x00-\x1f\x7f]/g, ' ')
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
 * Allowlist-only public error mapper (HIGH-02 & SEC-10).
 * Never echoes raw extractor/ffmpeg/python/bgutil stderr, internal hostnames,
 * or filesystem paths to public clients, while preserving every actionable user
 * status and photo-engine auto-fallback trigger (`NO_VIDEO_HERE`).
 */
export function sanitizePublicError(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : (raw instanceof Error ? raw.message : '')
  if (!text || !text.trim()) return 'Something went wrong. Please try again.'

  // Drop Python tracebacks before picking the diagnostic line
  const withoutTrace = text.split(/Traceback \(most recent call last\):/i)[0]
  const lines = withoutTrace.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const picked = lines.filter(l => /ERROR:/i.test(l)).pop() || lines[lines.length - 1] || text
  const lower = picked.toLowerCase()

  if (lower === 'cancelled') {
    return 'Cancelled'
  }
  if (/channel and playlist urls are not supported/.test(lower)) {
    return 'Channel and playlist URLs are not supported. Please paste a link to a specific video.'
  }
  if (/no downloadable media found/.test(lower)) {
    return 'No downloadable media found — post may be private or unsupported.'
  }
  if (/no video could be found|there is no video|no videos found/.test(lower)) {
    return 'No video could be found at this link.'
  }
  if (/unsupported url|this url is not supported/.test(lower)) {
    return 'This URL is not supported.'
  }
  if (/live streams? are not supported|\bis_live\b|\bis_upcoming\b/.test(lower)) {
    return 'Live streams are not supported.'
  }
  const durMatch = /exceeds the (\d+)-minute duration limit/.exec(lower)
  if (durMatch) {
    return `Video exceeds the ${durMatch[1]}-minute duration limit.`
  }
  if (/max-filesize|file is larger than|maximum size limit|streaming limit|too large/.test(lower)) {
    return 'File exceeds the maximum size limit.'
  }
  if (/sign in to confirm you.?re not a bot|\b429\b|too many requests|rate.?limit/.test(lower)) {
    return 'This video is temporarily rate-limited upstream. Please try again in a moment.'
  }
  if (/login required|you need to log in|requires a login|requires authentication|private video|members-only|account is private|age.?restricted|protected tweet/.test(lower)) {
    return 'This content is private or requires a login and cannot be downloaded.'
  }
  if (/not available in your country|geo.?restrict|withheld/.test(lower)) {
    return 'This video is geo-restricted and not available from this server.'
  }
  if (/video unavailable|is unavailable|has been removed|does not exist|\b404\b|\b410\b|account suspended/.test(lower)) {
    return 'This video is unavailable or has been removed.'
  }
  if (/empty or incomplete file/.test(lower)) {
    return 'Upstream returned an empty or incomplete file. Please try again.'
  }
  if (/server .* busy|busy right now/.test(lower)) {
    return 'Server is busy right now. Please try again in a moment.'
  }
  if (/download stalled|skip desktop|datacenter ip|timed out|timeout/.test(lower)) {
    return 'Download stalled or timed out upstream. Please try again or pick a lower quality.'
  }

  return 'Could not process this link right now. Please check the URL and try again.'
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
    const a = crypto.createHash('sha256').update(expectedToken, 'utf-8').digest()
    const b = crypto.createHash('sha256').update(providedToken, 'utf-8').digest()
    if (crypto.timingSafeEqual(a, b)) return true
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
