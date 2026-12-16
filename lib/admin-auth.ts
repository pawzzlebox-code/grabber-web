// Admin authentication for /admin and /api/admin/*.
// Uses constant-time SHA-256 comparison against ADMIN_SECRET (zero length oracle),
// issues an HMAC-signed HttpOnly SameSite=Strict session cookie (`__Host-` prefixed
// in production HTTPS), and enforces strict Origin / Sec-Fetch-Site CSRF guards.
// When ADMIN_SECRET is unset, admin login is disabled (never falls back to open).

import crypto from 'crypto'
import type { NextRequest } from 'next/server'
import { allowedOrigins, isAllowedOrigin } from './security.ts'

export const ADMIN_COOKIE_NAME = 'grabber_admin'
export const ADMIN_HOST_COOKIE_NAME = '__Host-grabber_admin'
const ADMIN_SESSION_TTL_SEC = 12 * 60 * 60 // 12 hours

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
