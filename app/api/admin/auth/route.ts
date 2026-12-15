import { NextRequest, NextResponse } from 'next/server'
import {
  buildAdminClearCookie,
  buildAdminSetCookie,
  isAdminConfigured,
  isAdminRequest,
  verifyAdminPassword,
} from '@/lib/admin-auth'
import { SlidingWindowLimiter, clientIpFrom } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'

// Strict brute-force limit: 5 login attempts per 15 min per IP.
const adminLoginLimiter = new SlidingWindowLimiter({ maxRequests: 5, windowMs: 15 * 60 * 1000 })

export async function GET(req: NextRequest) {
  return NextResponse.json(
    { configured: isAdminConfigured(), authenticated: isAdminRequest(req) },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}

export async function POST(req: NextRequest) {
  if (!isAdminConfigured()) {
    return NextResponse.json({ error: 'Admin panel is disabled (ADMIN_SECRET not set).' }, { status: 404 })
  }

  const rl = adminLoginLimiter.check(clientIpFrom(req))
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many login attempts. Try again later.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } },
    )
  }

  try {
    const body = await req.json()
    const secret = typeof body?.secret === 'string' ? body.secret : ''
    if (!verifyAdminPassword(secret)) {
      return NextResponse.json({ error: 'Invalid admin key.' }, { status: 401 })
    }
    return NextResponse.json(
      { ok: true },
      { headers: { 'Set-Cookie': buildAdminSetCookie(), 'Cache-Control': 'no-store' } },
    )
  } catch {
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400 })
  }
}

export async function DELETE() {
  return NextResponse.json(
    { ok: true },
    { headers: { 'Set-Cookie': buildAdminClearCookie(), 'Cache-Control': 'no-store' } },
  )
}
