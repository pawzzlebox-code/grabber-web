// Admin authentication for /admin and /api/admin/*.
// Uses timing-safe comparison against ADMIN_SECRET and issues an HMAC-signed
// HttpOnly SameSite=Strict session cookie. When ADMIN_SECRET is unset, admin
// login is disabled (never falls back to an open dashboard).

import crypto from 'crypto'
import type { NextRequest } from 'next/server'

export const ADMIN_COOKIE_NAME = 'grabber_admin'
const ADMIN_SESSION_TTL_SEC = 12 * 60 * 60 // 12 hours

export function isAdminConfigured(): boolean {
  return (process.env.ADMIN_SECRET || '').trim().length >= 8
}

function adminSecret(): string {
  return (process.env.ADMIN_SECRET || '').trim()
}

export function verifyAdminPassword(candidate: string): boolean {
  const expected = adminSecret()
  if (!expected || expected.length < 8 || !candidate) return false
  const a = Buffer.from(candidate, 'utf-8')
  const b = Buffer.from(expected, 'utf-8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function sign(payload: string): string {
  return crypto.createHmac('sha256', `admin:${adminSecret()}`).update(payload).digest('base64url')
}

export function mintAdminCookieToken(nowSec = Math.floor(Date.now() / 1000)): string {
  const exp = nowSec + ADMIN_SESSION_TTL_SEC
  const nonce = crypto.randomBytes(8).toString('hex')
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

export function buildAdminSetCookie(): string {
  const token = mintAdminCookieToken()
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
  return `${ADMIN_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ADMIN_SESSION_TTL_SEC}${secure}`
}

export function buildAdminClearCookie(): string {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
  return `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`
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

export function isAdminRequest(req: Pick<NextRequest, 'headers'>): boolean {
  if (!isAdminConfigured()) return false
  const token = readCookie(req.headers.get('cookie'), ADMIN_COOKIE_NAME)
  return verifyAdminCookieToken(token)
}
