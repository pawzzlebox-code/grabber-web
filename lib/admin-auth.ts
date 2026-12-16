// Admin authentication for /admin and /api/admin/*.
// Enforces two independent origin-verified layers:
//   1. Cloudflare Zero Trust Access RS256 `CF-Access-Jwt-Assertion` verification
//      against cached JWKS from `https://<team>/cdn-cgi/access/certs` (verifying
//      RS256 signature, `iss`, `aud`, `exp`, `nbf`, `iat`, and `type === 'app'`,
//      failing closed on partial/invalid config and no-op only when both
//      `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` are unset in local dev/tests).
//   2. Constant-time SHA-256 comparison against `ADMIN_SECRET` (zero length oracle),
//      issuing an HMAC-signed HttpOnly SameSite=Strict session cookie (`__Host-`
//      prefixed in production HTTPS) with strict Origin / Sec-Fetch-Site CSRF guards.
// When `ADMIN_SECRET` is unset, admin login is disabled (never falls back to open).

import crypto from 'crypto'
import type { NextRequest } from 'next/server'
import { allowedOrigins, isAllowedOrigin } from './security.ts'

export const ADMIN_COOKIE_NAME = 'grabber_admin'
export const ADMIN_HOST_COOKIE_NAME = '__Host-grabber_admin'
const ADMIN_SESSION_TTL_SEC = 12 * 60 * 60 // 12 hours

const CF_ACCESS_JWKS_TTL_MS = 60 * 60 * 1000 // 1 hour
const CF_ACCESS_JWKS_MAX_STALE_MS = 24 * 60 * 60 * 1000 // 24 hours max fallback on transient fetch failure
const CF_ACCESS_REFRESH_COOLDOWN_MS = 60 * 1000 // max 1 unknown-kid refresh per 60s (anti-DoS)
const CF_ACCESS_FETCH_TIMEOUT_MS = 5_000
const CF_ACCESS_CLOCK_SKEW_SEC = 30
const CF_ACCESS_MAX_JWT_CHARS = 8_192
const CF_TEAM_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/i
const CF_TEAM_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const BASE64URL_PART_RE = /^[A-Za-z0-9_-]+$/
const KID_RE = /^[A-Za-z0-9_-]{4,128}$/

interface JwksCacheEntry {
  keys: Map<string, crypto.KeyObject>
  fetchedAtMs: number
  lastForceRefreshMs: number
  lastFailedFetchMs: number
  inflight: Promise<Map<string, crypto.KeyObject> | null> | null
}

const jwksCache = new Map<string, JwksCacheEntry>()

export function resetCfAccessJwksCache(): void {
  jwksCache.clear()
}

export function isCfAccessConfigured(): boolean {
  const rawDomain = (process.env.CF_ACCESS_TEAM_DOMAIN || '').trim()
  const rawAud = (process.env.CF_ACCESS_AUD || '').trim()
  return rawDomain.length > 0 || rawAud.length > 0
}

/**
 * Normalizes `CF_ACCESS_TEAM_DOMAIN` into `<team>.cloudflareaccess.com`.
 * Strict suffix validation ensures JWKS fetches can only ever target
 * `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (zero SSRF surface).
 */
export function normalizeCfAccessTeamDomain(rawInput?: string): string | null {
  const raw = (rawInput ?? process.env.CF_ACCESS_TEAM_DOMAIN ?? '').trim()
  if (!raw) return null
  const stripped = raw.replace(/^https:\/\//i, '').replace(/\/+$/, '')
  if (CF_TEAM_HOST_RE.test(stripped)) {
    return stripped.toLowerCase()
  }
  if (CF_TEAM_SLUG_RE.test(stripped)) {
    return `${stripped.toLowerCase()}.cloudflareaccess.com`
  }
  return null
}

function parseCfAccessAudList(rawInput?: string | string[]): string[] {
  if (Array.isArray(rawInput)) {
    return rawInput.map((s) => String(s || '').trim()).filter(Boolean)
  }
  const raw = (rawInput ?? process.env.CF_ACCESS_AUD ?? '').trim()
  if (!raw) return []
  return raw.split(',').map((s) => s.trim()).filter(Boolean)
}

function parseCertsPayload(payload: unknown): Map<string, crypto.KeyObject> {
  const out = new Map<string, crypto.KeyObject>()
  if (!payload || typeof payload !== 'object') return out
  const obj = payload as Record<string, unknown>

  if (Array.isArray(obj.keys)) {
    for (const entry of obj.keys) {
      if (!entry || typeof entry !== 'object') continue
      const jwk = entry as Record<string, unknown>
      const kid = typeof jwk.kid === 'string' ? jwk.kid.trim() : ''
      if (!kid || !KID_RE.test(kid)) continue
      if (jwk.kty !== 'RSA' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') continue
      if (jwk.alg !== undefined && jwk.alg !== 'RS256') continue
      try {
        const keyObj = crypto.createPublicKey({
          key: { kty: 'RSA', n: jwk.n, e: jwk.e },
          format: 'jwk',
        })
        if (keyObj.asymmetricKeyType === 'rsa') {
          out.set(kid, keyObj)
        }
      } catch {
        // Ignore malformed JWK entry
      }
    }
  }

  if (Array.isArray(obj.public_certs)) {
    for (const entry of obj.public_certs) {
      if (!entry || typeof entry !== 'object') continue
      const rec = entry as Record<string, unknown>
      const kid = typeof rec.kid === 'string' ? rec.kid.trim() : ''
      const cert = typeof rec.cert === 'string' ? rec.cert : ''
      if (!kid || !KID_RE.test(kid) || out.has(kid) || !cert.includes('BEGIN CERTIFICATE')) continue
      try {
        const x509 = new crypto.X509Certificate(cert)
        if (x509.publicKey.asymmetricKeyType === 'rsa') {
          out.set(kid, x509.publicKey)
        }
      } catch {
        // Ignore malformed PEM entry
      }
    }
  }

  return out
}

async function resolveCfAccessPublicKey(
  teamDomain: string,
  kid: string,
  jwksFetcher: typeof fetch = fetch,
  nowMs = Date.now(),
): Promise<crypto.KeyObject | null> {
  let entry = jwksCache.get(teamDomain)
  if (!entry) {
    entry = { keys: new Map(), fetchedAtMs: 0, lastForceRefreshMs: 0, lastFailedFetchMs: 0, inflight: null }
    jwksCache.set(teamDomain, entry)
  }

  const isFresh = entry.fetchedAtMs > 0 && nowMs - entry.fetchedAtMs < CF_ACCESS_JWKS_TTL_MS
  if (isFresh && entry.keys.has(kid)) {
    return entry.keys.get(kid) || null
  }

  const failedRecently =
    entry.lastFailedFetchMs > 0 && nowMs - entry.lastFailedFetchMs < CF_ACCESS_REFRESH_COOLDOWN_MS
  const forceRefreshOnCooldown =
    isFresh && entry.lastForceRefreshMs > 0 && nowMs - entry.lastForceRefreshMs < CF_ACCESS_REFRESH_COOLDOWN_MS

  if (failedRecently || forceRefreshOnCooldown) {
    if (entry.fetchedAtMs > 0 && nowMs - entry.fetchedAtMs < CF_ACCESS_JWKS_MAX_STALE_MS) {
      return entry.keys.get(kid) || null
    }
    return null
  }

  if (!entry.inflight) {
    const wasUnknownKid = entry.fetchedAtMs > 0 && !entry.keys.has(kid)
    if (isFresh) {
      entry.lastForceRefreshMs = nowMs
    }
    const certsUrl = `https://${teamDomain}/cdn-cgi/access/certs`
    const currentEntry = entry
    entry.inflight = (async () => {
      try {
        const res = await jwksFetcher(certsUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          signal: AbortSignal.timeout(CF_ACCESS_FETCH_TIMEOUT_MS),
        })
        if (!res.ok) {
          currentEntry.lastFailedFetchMs = nowMs
          return null
        }
        const json = await res.json()
        const parsed = parseCertsPayload(json)
        if (parsed.size === 0) {
          currentEntry.lastFailedFetchMs = nowMs
          return null
        }
        currentEntry.keys = parsed
        currentEntry.fetchedAtMs = nowMs
        currentEntry.lastFailedFetchMs = 0
        if (wasUnknownKid && !parsed.has(kid)) {
          currentEntry.lastForceRefreshMs = nowMs
        }
        return parsed
      } catch {
        currentEntry.lastFailedFetchMs = nowMs
        return null
      } finally {
        currentEntry.inflight = null
      }
    })()
  }

  const refreshed = await entry.inflight
  if (refreshed && refreshed.has(kid)) {
    return refreshed.get(kid) || null
  }

  // Allow bounded stale key fallback only if JWKS was previously fetched within 24h
  if (entry.fetchedAtMs > 0 && nowMs - entry.fetchedAtMs < CF_ACCESS_JWKS_MAX_STALE_MS) {
    return entry.keys.get(kid) || null
  }
  return null
}

function decodeJwtJsonSegment(seg: string): Record<string, unknown> | null {
  try {
    const raw = Buffer.from(seg, 'base64url').toString('utf-8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

export interface VerifyCfAccessOptions {
  nowSec?: number
  nowMs?: number
  jwksFetcher?: typeof fetch
  teamDomain?: string
  aud?: string | string[]
}

/**
 * Verifies a Cloudflare Zero Trust Access RS256 `CF-Access-Jwt-Assertion` token.
 */
export async function verifyCfAccessJwt(
  token: string | undefined | null,
  opts?: VerifyCfAccessOptions,
): Promise<boolean> {
  const teamDomain = normalizeCfAccessTeamDomain(opts?.teamDomain)
  const expectedAuds = parseCfAccessAudList(opts?.aud)
  // Fail closed whenever either team domain or AUD is missing/invalid
  if (!teamDomain || expectedAuds.length === 0) {
    return false
  }

  if (typeof token !== 'string') return false
  const trimmed = token.trim()
  if (!trimmed || trimmed.length > CF_ACCESS_MAX_JWT_CHARS) return false

  const parts = trimmed.split('.')
  if (parts.length !== 3) return false
  const [headerB64, payloadB64, sigB64] = parts
  if (
    !BASE64URL_PART_RE.test(headerB64) ||
    !BASE64URL_PART_RE.test(payloadB64) ||
    !BASE64URL_PART_RE.test(sigB64)
  ) {
    return false
  }

  const header = decodeJwtJsonSegment(headerB64)
  if (!header || header.alg !== 'RS256') return false
  const kid = typeof header.kid === 'string' ? header.kid.trim() : ''
  if (!KID_RE.test(kid)) return false

  const payload = decodeJwtJsonSegment(payloadB64)
  if (!payload) return false

  // Reject unauthenticated Cloudflare Access login-page metadata JWTs
  // (`{ type: "meta", auth_status: "NONE", aud: <appid>, iss: <team> }`)
  // which are signed by the same team keypair!
  if (payload.type === 'meta' || (payload.type !== undefined && payload.type !== 'app')) {
    return false
  }
  if (payload.auth_status === 'NONE') {
    return false
  }
  const hasIdentity =
    (typeof payload.sub === 'string' && payload.sub.length > 0) ||
    (typeof payload.email === 'string' && payload.email.length > 0) ||
    (typeof payload.common_name === 'string' && payload.common_name.length > 0)
  if (!hasIdentity) {
    return false
  }

  const expectedIss = `https://${teamDomain}`
  if (payload.iss !== expectedIss) {
    return false
  }

  const tokenAuds: string[] =
    typeof payload.aud === 'string'
      ? [payload.aud]
      : Array.isArray(payload.aud)
        ? payload.aud.filter((v): v is string => typeof v === 'string')
        : []
  if (!tokenAuds.some((a) => expectedAuds.includes(a))) {
    return false
  }

  const nowMs = opts?.nowMs ?? (opts?.nowSec !== undefined ? opts.nowSec * 1000 : Date.now())
  const nowSec = opts?.nowSec ?? Math.floor(nowMs / 1000)

  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
    return false
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || payload.nbf > nowSec + CF_ACCESS_CLOCK_SKEW_SEC)
  ) {
    return false
  }
  if (
    payload.iat !== undefined &&
    (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > nowSec + CF_ACCESS_CLOCK_SKEW_SEC)
  ) {
    return false
  }

  const publicKey = await resolveCfAccessPublicKey(teamDomain, kid, opts?.jwksFetcher, nowMs)
  if (!publicKey) return false

  try {
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf-8')
    const signature = Buffer.from(sigB64, 'base64url')
    return crypto.verify('RSA-SHA256', signingInput, publicKey, signature)
  } catch {
    return false
  }
}

/**
 * Verifies the incoming request's `CF-Access-Jwt-Assertion` header when
 * `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` are configured; returns `true`
 * (no-op) only when both env vars are unset (local dev / unit tests).
 */
export async function verifyCfAccessRequest(
  req: { headers: Pick<Headers, 'get'> },
  opts?: VerifyCfAccessOptions,
): Promise<boolean> {
  if (!isCfAccessConfigured() && !opts?.teamDomain && !opts?.aud) {
    return true
  }
  const assertion = req.headers.get('cf-access-jwt-assertion')
  return verifyCfAccessJwt(assertion, opts)
}

export async function authorizeAdminRequest(
  req: { headers: Pick<Headers, 'get'> },
  opts?: VerifyCfAccessOptions,
): Promise<{ cfAccessOk: boolean; adminOk: boolean }> {
  const cfAccessOk = await verifyCfAccessRequest(req, opts)
  if (!cfAccessOk) {
    return { cfAccessOk: false, adminOk: false }
  }
  return { cfAccessOk: true, adminOk: isAdminRequest(req) }
}

export function isAdminConfigured(): boolean {
  return (process.env.ADMIN_SECRET || '').trim().length >= 8
}

function adminSecret(): string {
  return (process.env.ADMIN_SECRET || '').trim()
}

/**
 * Constant-time password verification using SHA-256 digests so comparison
 * always operates on 32-byte buffers without leaking `ADMIN_SECRET` length.
 */
export function verifyAdminPassword(candidate: string): boolean {
  const expected = adminSecret()
  if (!expected || expected.length < 8 || typeof candidate !== 'string' || !candidate) {
    return false
  }
  const a = crypto.createHash('sha256').update(candidate, 'utf-8').digest()
  const b = crypto.createHash('sha256').update(expected, 'utf-8').digest()
  return crypto.timingSafeEqual(a, b)
}

function sign(payload: string): string {
  return crypto.createHmac('sha256', `admin:${adminSecret()}`).update(payload).digest('base64url')
}

export function mintAdminCookieToken(nowSec = Math.floor(Date.now() / 1000)): string {
  const exp = nowSec + ADMIN_SESSION_TTL_SEC
  const nonce = crypto.randomBytes(12).toString('base64url')
  const payload = `${exp}.${nonce}`
  return `${payload}.${sign(payload)}`
}

export function verifyAdminCookieToken(token: string | undefined | null, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (!isAdminConfigured() || !token) return false
  const parts = token.split('.')
  if (parts.length !== 3) return false
  const [expStr, nonce, sig] = parts
  const exp = parseInt(expStr, 10)
  if (!Number.isFinite(exp) || exp <= nowSec || !nonce) return false
  const expected = sign(`${expStr}.${nonce}`)
  const a = Buffer.from(sig, 'utf-8')
  const b = Buffer.from(expected, 'utf-8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function activeAdminCookieName(): string {
  return process.env.NODE_ENV === 'production' ? ADMIN_HOST_COOKIE_NAME : ADMIN_COOKIE_NAME
}

export function buildAdminSetCookie(): string {
  const token = mintAdminCookieToken()
  const isProd = process.env.NODE_ENV === 'production'
  const secure = isProd ? '; Secure' : ''
  return `${activeAdminCookieName()}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ADMIN_SESSION_TTL_SEC}${secure}`
}

export function buildAdminClearCookie(): string {
  const isProd = process.env.NODE_ENV === 'production'
  const secure = isProd ? '; Secure' : ''
  return `${activeAdminCookieName()}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`
}

export function buildAdminClearCookies(): string[] {
  const isProd = process.env.NODE_ENV === 'production'
  if (!isProd) return [buildAdminClearCookie()]
  return [
    `${ADMIN_HOST_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure`,
    `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure`,
  ]
}

function readCookie(cookieHeader: string | null, name: string): string | undefined {
  if (!cookieHeader) return undefined
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return undefined
}

export function isAdminRequest(req: { headers: Pick<Headers, 'get'> }): boolean {
  if (!isAdminConfigured()) return false
  if (isCfAccessConfigured() && !req.headers.get('cf-access-jwt-assertion')) {
    return false
  }
  const rawCookie = req.headers.get('cookie')
  const hostToken = readCookie(rawCookie, ADMIN_HOST_COOKIE_NAME)
  if (hostToken && verifyAdminCookieToken(hostToken)) return true
  const stdToken = readCookie(rawCookie, ADMIN_COOKIE_NAME)
  return verifyAdminCookieToken(stdToken)
}

/**
 * Strict CSRF / cross-origin guard for state-changing `/api/admin/*` endpoints.
 */
export function isValidAdminMutationRequest(req: Pick<NextRequest, 'headers'>): boolean {
  const secFetchSite = (req.headers.get('sec-fetch-site') || '').trim().toLowerCase()
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false
  }

  const host = (req.headers.get('host') || '').trim().toLowerCase()
  const origin = (req.headers.get('origin') || '').trim().replace(/\/+$/, '')
  const configuredOrigins = allowedOrigins()

  const matchesOrigin = (candidate: string): boolean => {
    if (configuredOrigins.size > 0) {
      return isAllowedOrigin(candidate)
    }
    if (!host) return false
    try {
      const u = new URL(candidate)
      return u.host.toLowerCase() === host
    } catch {
      return false
    }
  }

  if (origin) {
    return matchesOrigin(origin)
  }

  const referer = (req.headers.get('referer') || '').trim()
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin
      return matchesOrigin(refOrigin)
    } catch {
      return false
    }
  }

  return secFetchSite === 'same-origin'
}
