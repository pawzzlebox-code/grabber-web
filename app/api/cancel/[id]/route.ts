import { NextRequest, NextResponse } from 'next/server'
import { cancelDownload } from '@/lib/downloads'
import { corsHeadersFor, isAllowedOrigin, sanitizePublicError } from '@/lib/security'

export const dynamic = 'force-dynamic'

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return new NextResponse(null, { status: 403 })
  }
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(origin, 'POST, OPTIONS') })
}

// Cancel an in-flight download: kills the child process, deletes the output
// file from disk, removes the job from the registry. Idempotent.
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 })
  }
  const headers = { 'Cache-Control': 'no-store', ...corsHeadersFor(origin, 'POST, OPTIONS') }

  try {
    cancelDownload(params.id)
    return NextResponse.json({ ok: true }, { headers })
  } catch (err: any) {
    return NextResponse.json({ error: sanitizePublicError(err) }, { status: 500, headers })
  }
}
