// Cloudflare Turnstile verification + signed short-lived session cookie.
//
// When TURNSTILE_SECRET_KEY is unset (local dev), verification is a no-op so
// developers aren't blocked. When set in production, protected API routes
// accept EITHER:
//   1. A valid HMAC-signed `grabber_verified` HttpOnly session cookie (issued
//      by POST /api/verify or inline on first verified request), OR
//   2. A fresh `x-turnstile-token` header verified with Cloudflare Siteverify.

import crypto from 'crypto'
import type { NextRequest } from 'next/server'
import { isTrustedTwitterCdnUrl } from './twitter-fast.ts'

export const TURNSTILE_COOKIE_NAME = 'grabber_verified'
const SESSION_TTL_SEC = parseInt(process.env.TURNSTILE_SESSION_TTL_SEC || '1800', 10) // 30 min
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

// Ephemeral fallback signing secret if TURNSTILE_SESSION_SECRET isn't explicitly set.
const FALLBACK_SESSION_SECRET = crypto.randomBytes(32).toString('hex')

export function isTurnstileEnabled(): boolean {
  return !!(process.env.TURNSTILE_SECRET_KEY || '').trim()
}

function sessionSecret(): string {
  return (process.env.TURNSTILE_SESSION_SECRET || process.env.TURNSTILE_SECRET_KEY || FALLBACK_SESSION_SECRET).trim()
}

function signPayload(payload: string): string {
  return crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url')
}

/**
 * Mint an HMAC-signed short-lived session token (expiry + random nonce).
 *
 * Deliberately NOT bound to exact client IP: mobile clients behind Cloudflare
 * frequently roam between IPv4/IPv6 (Happy Eyeballs), iCloud Private Relay, or
 * carrier CGNAT pools between consecutive requests. The cookie is HttpOnly,
 * Secure, SameSite=Lax, and HMAC-signed with a 256-bit secret, while per-IP
 * rate limiting still runs independently on every request.
 */
export function mintSessionToken(_ip = '', nowSec = Math.floor(Date.now() / 1000)): string {
  const exp = nowSec + SESSION_TTL_SEC
  const nonce = crypto.randomBytes(12).toString('base64url')
  const payload = `${exp}.${nonce}`
  const sig = signPayload(payload)
  return `${payload}.${sig}`
}

export function verifySessionToken(
  token: string | undefined | null,
  _ip = '',
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!token) return false
  const parts = token.split('.')
  if (parts.length !== 3) return false
  const [expStr, nonce, sig] = parts
  const exp = parseInt(expStr, 10)
  if (!Number.isFinite(exp) || exp <= nowSec || !nonce) return false

  const expectedSig = signPayload(`${expStr}.${nonce}`)
  const a = Buffer.from(sig, 'utf-8')
  const b = Buffer.from(expectedSig, 'utf-8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

export function buildSessionSetCookie(ip: string): string {
  const token = mintSessionToken(ip)
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
  return `${TURNSTILE_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}${secure}`
}

function readCookie(cookieHeader: string | null, name: string): string | undefined {
  if (!cookieHeader) return undefined
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim()
    }
  }
  return undefined
}

const STREAM_TOKEN_TTL_SEC = 1800 // 30 min

/**
 * Mint an HMAC-signed token authorizing `/api/stream` to proxy a specific
 * `video.twimg.com` / `*.twimg.com` `directUrl` (prevents open-proxy & third-party
 * origin signing abuse while enabling zero-disk X CDN fallback).
 */
export function mintStreamToken(
  directUrl: string,
  nowSec = Math.floor(Date.now() / 1000),
  ttlSec = STREAM_TOKEN_TTL_SEC,
): string {
  const cleanUrl = (directUrl || '').trim()
  if (!isTrustedTwitterCdnUrl(cleanUrl)) return ''
  const exp = nowSec + Math.max(60, ttlSec)
  const sig = signPayload(`stream:${exp}:${cleanUrl}`)
  return `${exp}.${sig}`
}

export function verifyStreamToken(
  token: string | undefined | null,
  directUrl: string | undefined | null,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!token || !directUrl) return false
  const cleanUrl = directUrl.trim()
  if (!isTrustedTwitterCdnUrl(cleanUrl)) return false
  const dot = token.indexOf('.')
  if (dot <= 0 || dot === token.length - 1) return false
  const expStr = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const exp = parseInt(expStr, 10)
  if (!Number.isFinite(exp) || exp <= nowSec) return false

  const expectedSig = signPayload(`stream:${expStr}:${cleanUrl}`)
  const a = Buffer.from(sig, 'utf-8')
  const b = Buffer.from(expectedSig, 'utf-8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

/**
 * Fast, zero-network precheck used before charging per-IP rate limiters:
 * returns true if Turnstile is disabled, a valid session cookie is present,
 * or a fresh `x-turnstile-token` header is attached for inline verification.
 */
export function hasTurnstileCredential(
  req: Pick<NextRequest, 'headers'>,
  ip = '',
): boolean {
  if (!isTurnstileEnabled()) return true
  const cookieToken = readCookie(req.headers.get('cookie'), TURNSTILE_COOKIE_NAME)
  if (verifySessionToken(cookieToken, ip)) return true
  const headerToken = (req.headers.get('x-turnstile-token') || '').trim()
  return headerToken.length > 0
}

export async function verifyTurnstileToken(
  token: string,
  ip: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; error?: string }> {
  const secret = (process.env.TURNSTILE_SECRET_KEY || '').trim()
  if (!secret) return { ok: true }
  if (!token || !token.trim()) return { ok: false, error: 'Verification required.' }

  try {
    const form = new URLSearchParams()
    form.set('secret', secret)
    form.set('response', token.trim())
    if (ip) form.set('remoteip', ip)

    const res = await fetchImpl(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    })
    if (!res.ok) {
      return { ok: false, error: 'Verification service unavailable. Please retry.' }
    }
    const data = (await res.json()) as { success?: boolean; 'error-codes'?: string[] }
    if (data.success) return { ok: true }
    console.warn('[turnstile] siteverify rejected:', data['error-codes'] || data)
    return { ok: false, error: 'Bot verification failed. Please reload and try again.' }
  } catch {
    return { ok: false, error: 'Verification check failed. Please retry.' }
  }
}

export interface TurnstileCheckResult {
  ok: boolean
  error?: string
  setCookie?: string
}

/**
 * Enforce Turnstile on a protected API request when TURNSTILE_SECRET_KEY is set.
 * Accepts an existing valid session cookie OR a fresh `x-turnstile-token` header.
 */
export async function checkTurnstileRequest(
  req: Pick<NextRequest, 'headers'>,
  ip: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TurnstileCheckResult> {
  if (!isTurnstileEnabled()) return { ok: true }

  const cookieToken = readCookie(req.headers.get('cookie'), TURNSTILE_COOKIE_NAME)
  if (verifySessionToken(cookieToken, ip)) {
    return { ok: true }
  }

  const headerToken = req.headers.get('x-turnstile-token') || ''
  if (!headerToken) {
    return { ok: false, error: 'Human verification required. Please refresh the page.' }
  }

  const verified = await verifyTurnstileToken(headerToken, ip, fetchImpl)
  if (!verified.ok) return { ok: false, error: verified.error }

  return { ok: true, setCookie: buildSessionSetCookie(ip) }
}
