import { NextRequest, NextResponse } from 'next/server'
import { authorizeAdminRequest, isAdminConfigured } from '@/lib/admin-auth'
import { ADMIN_DASHBOARD_SCRIPT, ADMIN_LOGIN_SCRIPT } from '@/lib/admin-ui'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0' }

export async function GET(req: NextRequest) {
  if (!isAdminConfigured()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })
  }

  const { cfAccessOk, adminOk } = await authorizeAdminRequest(req)
  if (!cfAccessOk) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  }

  const mode = req.nextUrl.searchParams.get('v')
  const scriptBody = adminOk && mode !== 'auth' ? ADMIN_DASHBOARD_SCRIPT : ADMIN_LOGIN_SCRIPT

  return new NextResponse(scriptBody, {
    status: 200,
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'private, no-store, max-age=0',
      'Vary': 'Cookie',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
