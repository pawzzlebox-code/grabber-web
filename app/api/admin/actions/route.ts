import { NextRequest, NextResponse } from 'next/server'
import { authorizeAdminRequest, isAdminConfigured, isValidAdminMutationRequest } from '@/lib/admin-auth'
import { analytics } from '@/lib/analytics'
import { clearInfoCache, reclaimDiskSpace } from '@/lib/downloads'
import { reclaimPhotoSpace } from '@/lib/photos'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'private, no-store' }

export async function POST(req: NextRequest) {
  if (!isAdminConfigured()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })
  }
  if (!isValidAdminMutationRequest(req)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  }
  const { cfAccessOk, adminOk } = await authorizeAdminRequest(req)
  if (!cfAccessOk) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE })
  }
  if (!adminOk) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE })
  }

  try {
    const body = await req.json()
    const action = body?.action

    if (action === 'maintenance') {
      const state = analytics.setMaintenance({
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        message: typeof body.message === 'string' ? body.message : undefined,
      })
      return NextResponse.json({ ok: true, maintenance: state }, { headers: NO_STORE })
    }

    if (action === 'clear-temp') {
      const freedBytes = reclaimDiskSpace() + reclaimPhotoSpace()
      return NextResponse.json({ ok: true, freedBytes }, { headers: NO_STORE })
    }

    if (action === 'clear-cache') {
      clearInfoCache()
      return NextResponse.json({ ok: true }, { headers: NO_STORE })
    }

    if (action === 'clear-activity') {
      analytics.clearActivity()
      return NextResponse.json({ ok: true }, { headers: NO_STORE })
    }

    return NextResponse.json({ error: 'Unknown action.' }, { status: 400, headers: NO_STORE })
  } catch {
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400, headers: NO_STORE })
  }
}
