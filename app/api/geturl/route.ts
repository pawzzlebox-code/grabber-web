import { NextRequest, NextResponse } from 'next/server'
import { spawn } from 'child_process'
import {
  corsHeadersFor,
  isAllowedOrigin,
  sanitizePublicError,
  validateFormatId,
  validatePublicUrl,
} from '@/lib/security'
import { clientIpFrom, infoLimiter } from '@/lib/rate-limit'
import { checkTurnstileRequest } from '@/lib/turnstile'

export const dynamic = 'force-dynamic'

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return new NextResponse(null, { status: 403 })
  }
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(origin, 'POST, OPTIONS') })
}

// Returns the direct video URL so the browser can download it itself,
// bypassing the server (faster, saves server bandwidth).
export async function POST(req: NextRequest) {
  const origin = req.headers.get('origin')
  if (!isAllowedOrigin(origin)) {
    return NextResponse.json({ error: 'Origin not allowed.' }, { status: 403 })
  }
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    ...corsHeadersFor(origin, 'POST, OPTIONS'),
  }

  const ip = clientIpFrom(req)
  const rl = infoLimiter.check(ip)
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many requests. Please wait a moment.' },
      { status: 429, headers: { ...headers, 'Retry-After': String(rl.retryAfterSec) } },
    )
  }
  const ts = await checkTurnstileRequest(req, ip)
  if (!ts.ok) {
    return NextResponse.json({ error: ts.error || 'Verification required.' }, { status: 403, headers })
  }
  if (ts.setCookie) headers['Set-Cookie'] = ts.setCookie

  try {
    const body = await req.json()
    const checkedUrl = await validatePublicUrl(body?.url)
    if (!checkedUrl.ok) {
      return NextResponse.json({ error: checkedUrl.error }, { status: 400, headers })
    }

    const checkedFmt = validateFormatId(body?.formatId)
    if (!checkedFmt.ok) {
      return NextResponse.json({ error: checkedFmt.error }, { status: 400, headers })
    }

    const args = ['--get-url', '--no-playlist']
    if (checkedFmt.formatId) args.push('-f', checkedFmt.formatId)
    // End of options — prevents any URL starting with '-' from being parsed as a flag.
    args.push('--', checkedUrl.url)

    const directUrl = await new Promise<string>((resolve, reject) => {
      const proc = spawn('yt-dlp', args)
      let stdout = ''
      let stderr = ''
      proc.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
      proc.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
      const timeout = setTimeout(() => { proc.kill(); reject(new Error('Timeout')) }, 30000)
      proc.on('error', (err) => {
        clearTimeout(timeout)
        reject(err)
      })
      proc.on('close', (code) => {
        clearTimeout(timeout)
        if (code === 0) {
          resolve(stdout.trim().split('\n')[0])
        } else {
          reject(new Error(stderr || 'Failed to resolve direct URL'))
        }
      })
    })

    return NextResponse.json({ url: directUrl }, { headers })
  } catch (err: any) {
    return NextResponse.json({ error: sanitizePublicError(err) }, { status: 500, headers })
  }
}
