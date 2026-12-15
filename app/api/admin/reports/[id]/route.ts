import { NextRequest, NextResponse } from 'next/server'
import { isAdminRequest } from '@/lib/admin-auth'
import { analytics } from '@/lib/analytics'

export const dynamic = 'force-dynamic'

export async function PATCH(req: NextRequest, { params }: { params: { id: string } }) {
  if (!isAdminRequest(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  try {
    const body = await req.json()
    const status = body?.status === 'resolved' ? 'resolved' : body?.status === 'open' ? 'open' : null
    if (!status) return NextResponse.json({ error: 'Invalid status.' }, { status: 400 })
    const ok = analytics.setBugReportStatus(params.id, status)
    if (!ok) return NextResponse.json({ error: 'Report not found.' }, { status: 404 })
    return NextResponse.json({ ok: true })
  } catch {
    return NextResponse.json({ error: 'Invalid payload.' }, { status: 400 })
  }
}

export async function DELETE(req: NextRequest, { params }: { params: { id: string } }) {
  if (!isAdminRequest(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const ok = analytics.deleteBugReport(params.id)
  if (!ok) return NextResponse.json({ error: 'Report not found.' }, { status: 404 })
  return NextResponse.json({ ok: true })
}
