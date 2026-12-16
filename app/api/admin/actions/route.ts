import { NextRequest, NextResponse } from 'next/server'
import { isAdminRequest } from '@/lib/admin-auth'
import { analytics } from '@/lib/analytics'
import { clearInfoCache, reclaimDiskSpace } from '@/lib/downloads'
import { reclaimPhotoSpace } from '@/lib/photos'

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const body = await req.json()
    const action = body?.action

    if (action === 'maintenance') {
      const state = analytics.setMaintenance({
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        message: typeof body.message === 'string' ? body.message : undefined,
      })
      return NextResponse.json({ ok: true, maintenance: state })
    }

    if (action === 'clear-temp') {
      const freedBytes = reclaimDiskSpace() + reclaimPhotoSpace()
      return NextResponse.json({ ok: true, freedBytes })
    }

    if (action === 'clear-cache') {
      clearInfoCache()
      return NextResponse.json({ ok: true })
    }

    if (action === 'clear-activity') {
      analytics.clearActivity()
      return NextResponse.json({ ok: true })
    }

    return NextResponse.json({ error: 'Unknown action.' }, { status: 400 })
  } catch {
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400 })
  }
}
