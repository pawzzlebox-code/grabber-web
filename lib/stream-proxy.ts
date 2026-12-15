// Redirect-safe, zero-disk upstream media fetcher for /api/stream (Phase 2A).
// Re-validates every redirect hop through validatePublicUrl() so a public URL
// cannot redirect to 127.0.0.1, RFC1918, Tailscale, or cloud metadata IPs.

import { validatePublicUrl, type DnsResolver } from './security'

const MAX_REDIRECTS = 3
const DEFAULT_MAX_STREAM_BYTES = parseInt(
  process.env.MAX_FILESIZE_BYTES || String(500 * 1024 * 1024),
  10,
)

const ALLOWED_MEDIA_PREFIXES = [
  'video/',
  'audio/',
  'image/',
  'application/octet-stream',
  'binary/octet-stream',
]

export function isAllowedMediaContentType(contentType: string | null): boolean {
  if (!contentType) return false
  const mime = contentType.split(';')[0].trim().toLowerCase()
  return ALLOWED_MEDIA_PREFIXES.some(prefix => mime.startsWith(prefix))
}

export class StreamProxyError extends Error {
  readonly statusCode: number
  constructor(statusCode: number, message: string) {
    super(message)
    this.statusCode = statusCode
    this.name = 'StreamProxyError'
  }
}

export async function fetchValidatedMediaStream(opts: {
  url: string
  referer?: string
  range?: string | null
  signal?: AbortSignal
  maxBytes?: number
  fetchImpl?: typeof fetch
  resolver?: DnsResolver
}): Promise<{ response: Response; finalUrl: string }> {
  const fetchFn = opts.fetchImpl || fetch
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_STREAM_BYTES

  let currentUrl = opts.url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const checked = await validatePublicUrl(currentUrl, { resolver: opts.resolver })
    if (!checked.ok) {
      throw new StreamProxyError(400, checked.error)
    }

    const reqHeaders: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    }
    if (opts.referer) {
      reqHeaders['Referer'] = opts.referer
      try {
        const ref = new URL(opts.referer)
        reqHeaders['Origin'] = `${ref.protocol}//${ref.host}`
      } catch {}
    }
    if (opts.range) {
      reqHeaders['Range'] = opts.range
    }

    const res = await fetchFn(checked.url, {
      method: 'GET',
      headers: reqHeaders,
      redirect: 'manual',
      signal: opts.signal,
    })

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      try { await res.body?.cancel() } catch {}
      if (!location) {
        throw new StreamProxyError(502, 'Upstream redirect had no Location header.')
      }
      if (hop === MAX_REDIRECTS) {
        throw new StreamProxyError(502, 'Too many upstream redirects.')
      }
      try {
        currentUrl = new URL(location, checked.url).toString()
      } catch {
        throw new StreamProxyError(502, 'Upstream returned an invalid redirect URL.')
      }
      continue
    }

    if (!res.ok && res.status !== 206) {
      try { await res.body?.cancel() } catch {}
      throw new StreamProxyError(res.status === 416 ? 416 : 502, `Upstream returned HTTP ${res.status}.`)
    }

    const contentType = res.headers.get('content-type')
    if (!isAllowedMediaContentType(contentType)) {
      try { await res.body?.cancel() } catch {}
      throw new StreamProxyError(415, 'Upstream URL did not return a downloadable media stream.')
    }

    const lenHeader = res.headers.get('content-length')
    if (lenHeader) {
      const len = parseInt(lenHeader, 10)
      if (Number.isFinite(len) && len > maxBytes) {
        try { await res.body?.cancel() } catch {}
        throw new StreamProxyError(413, `File exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB streaming limit.`)
      }
    }

    return { response: res, finalUrl: checked.url }
  }

  throw new StreamProxyError(502, 'Too many upstream redirects.')
}
