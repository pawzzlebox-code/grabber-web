import { NextRequest, NextResponse } from 'next/server'
import {
  buildAdminClearCookies,
  buildAdminSetCookie,
  isAdminConfigured,
  isAdminRequest,
  isValidAdminMutationRequest,
  verifyAdminPassword,
  verifyCfAccessRequest,
} from '@/lib/admin-auth'
import { SlidingWindowLimiter, clientIpFrom } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'

// Strict brute-force limit: 5 login attempts per 15 min per IP (/64 IPv6).
const adminLoginLimiter = new SlidingWindowLimiter({ maxRequests: 5, windowMs: 15 * 60 * 1000 })

const NO_STORE = { 'Cache-Control': 'private, no-store' }

export async function GET(req: NextRequest) {
  if (!isAdminConfigured()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })
  }
  if (!(await verifyCfAccessRequest(req))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  }
  return NextResponse.json(
    { authenticated: isAdminRequest(req) },
    { headers: NO_STORE },
  )
}

export async function POST(req: NextRequest) {
  if (!isAdminConfigured()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })
  }
  if (!(await verifyCfAccessRequest(req))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  }
  if (!isValidAdminMutationRequest(req)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  }

  const rl = adminLoginLimiter.check(clientIpFrom(req))
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many login attempts. Try again later.' },
      { status: 429, headers: { ...NO_STORE, 'Retry-After': String(rl.retryAfterSec) } },
    )
  }

  try {
    const body = await req.json()
    const secret = typeof body?.secret === 'string' ? body.secret : ''
    if (!verifyAdminPassword(secret)) {
      return NextResponse.json({ error: 'Invalid credentials.' }, { status: 401, headers: NO_STORE })
    }
    return NextResponse.json(
      { ok: true },
      { headers: { 'Set-Cookie': buildAdminSetCookie(), ...NO_STORE } },
    )
  } catch {
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400, headers: NO_STORE })
  }
}

export async function DELETE(req: NextRequest) {
  if (!isAdminConfigured()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })
  }
  if (!(await verifyCfAccessRequest(req))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  }
  if (!isValidAdminMutationRequest(req)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  }
  const res = NextResponse.json({ ok: true }, { headers: NO_STORE })
  for (const cookie of buildAdminClearCookies()) {
    res.headers.append('Set-Cookie', cookie)
  }
  return res
}
