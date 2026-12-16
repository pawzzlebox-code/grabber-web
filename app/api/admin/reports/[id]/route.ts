import { NextRequest, NextResponse } from 'next/server'
import { authorizeAdminRequest, isAdminConfigured, isValidAdminMutationRequest } from '@/lib/admin-auth'
import { analytics } from '@/lib/analytics'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'private, no-store' }
const REPORT_ID_RE = /^[0-9a-f]{8,32}$/i

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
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
  const { id } = await params
  if (!REPORT_ID_RE.test(id)) {
    return NextResponse.json({ error: 'Report not found.' }, { status: 404, headers: NO_STORE })
  }
  try {
    const body = await req.json()
    const status = body?.status === 'resolved' ? 'resolved' : body?.status === 'open' ? 'open' : null
    if (!status) return NextResponse.json({ error: 'Invalid status.' }, { status: 400, headers: NO_STORE })
    const ok = analytics.setBugReportStatus(id, status)
    if (!ok) return NextResponse.json({ error: 'Report not found.' }, { status: 404, headers: NO_STORE })
    return NextResponse.json({ ok: true }, { headers: NO_STORE })
  } catch {
    return NextResponse.json({ error: 'Invalid payload.' }, { status: 400, headers: NO_STORE })
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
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
  const { id } = await params
  if (!REPORT_ID_RE.test(id)) {
    return NextResponse.json({ error: 'Report not found.' }, { status: 404, headers: NO_STORE })
  }
  const ok = analytics.deleteBugReport(id)
  if (!ok) return NextResponse.json({ error: 'Report not found.' }, { status: 404, headers: NO_STORE })
  return NextResponse.json({ ok: true }, { headers: NO_STORE })
}
