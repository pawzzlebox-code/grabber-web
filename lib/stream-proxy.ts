// Redirect-safe, DNS-rebinding-proof, zero-disk upstream media fetcher for /api/stream.
// Re-validates every redirect hop through validatePublicUrl(), pins the verified
// DNS IP at socket-connect time (eliminating TTL=0 DNS rebinding TOCTOU), blocks
// active content types (image/svg+xml, html, xml), and caps chunked byte streams.

import http from 'http'
import https from 'https'
import { Readable } from 'stream'
import { isBlockedIp, validatePublicUrl, type DnsResolver, type VerifiedAddress } from './security.ts'

const MAX_REDIRECTS = 3
const UPSTREAM_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_STREAM_BYTES = parseInt(
  process.env.MAX_FILESIZE_BYTES || String(500 * 1024 * 1024),
  10,
)

const ALLOWED_MEDIA_PREFIXES = [
  'video/',
  'audio/',
  'application/octet-stream',
  'binary/octet-stream',
]

const ALLOWED_RASTER_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/heic',
  'image/heif',
])

export function isAllowedMediaContentType(contentType: string | null): boolean {
  if (!contentType) return false
  const mime = contentType.split(';')[0].trim().toLowerCase()
  if (!mime) return false
  // Explicitly block SVG, XML, HTML, scripts, JSON, and text/* (fixes HIGH-03 Same-Origin SVG XSS)
  if (
    mime.includes('svg') ||
    mime.includes('xml') ||
    mime.includes('html') ||
    mime.includes('script') ||
    mime.includes('json') ||
    mime.startsWith('text/')
  ) {
    return false
  }
  if (ALLOWED_RASTER_IMAGE_MIMES.has(mime)) return true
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

/**
 * Wrap a `ReadableStream<Uint8Array>` so chunked responses without `Content-Length`
 * are aborted the instant cumulative bytes exceed `maxBytes` (HIGH-03).
 */
export function enforceMaxStreamBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): ReadableStream<Uint8Array> | null {
  if (!body) return null
  const reader = body.getReader()
  let seen = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      seen += value.byteLength
      if (seen > maxBytes) {
        try { await reader.cancel() } catch {}
        controller.error(
          new StreamProxyError(413, `Stream exceeded the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`),
        )
        return
      }
      controller.enqueue(value)
    },
    async cancel(reason) {
      try { await reader.cancel(reason) } catch {}
    },
  })
}

/**
 * Perform a single non-redirecting HTTP(S) GET pinned strictly to the pre-verified
 * DNS IP addresses returned by `validatePublicUrl()` (eliminates DNS rebinding TOCTOU
 * while preserving native TLS SNI + X.509 hostname verification).
 */
function pinnedNodeFetch(
  parsed: URL,
  verifiedAddresses: VerifiedAddress[],
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const safePool = verifiedAddresses.filter(a => !isBlockedIp(a.address))
    if (safePool.length === 0) {
      reject(new StreamProxyError(400, 'Private or local network addresses are not allowed.'))
      return
    }

    const isHttps = parsed.protocol === 'https:'
    const mod = isHttps ? https : http
    const lookup = (
      _hostname: string,
      options: any,
      cb: (err: NodeJS.ErrnoException | null, address: any, family?: number) => void,
    ) => {
      const wantAll = typeof options === 'object' && options !== null && Boolean(options.all)
      const reqFam = typeof options === 'number' ? options : (options?.family || 0)
      const matching = reqFam === 4 || reqFam === 6
        ? safePool.filter(a => a.family === reqFam)
        : safePool
      const chosen = matching.length > 0 ? matching : safePool
      if (wantAll) {
        cb(null, chosen.map(a => ({ address: a.address, family: a.family })))
      } else {
        cb(null, chosen[0].address, chosen[0].family)
      }
    }

    const req = mod.request(
      parsed,
      {
        method: 'GET',
        headers,
        lookup,
        ...(isHttps ? { servername: parsed.hostname.replace(/^\[|\]$/g, '') } : {}),
      },
      (res) => {
        req.setTimeout(0)
        const status = res.statusCode || 502
        const resHeaders = new Headers()
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item)
          } else if (typeof v === 'string') {
            resHeaders.set(k, v)
          }
        }
        // Null-body statuses (204, 304) and redirects
        if (status === 204 || status === 304 || (status >= 300 && status < 400)) {
          res.resume()
          resolve(new Response(null, { status, headers: resHeaders }))
          return
        }
        const webBody = Readable.toWeb(res) as ReadableStream<Uint8Array>
        resolve(new Response(webBody, { status, headers: resHeaders }))
      },
    )

    req.setTimeout(UPSTREAM_CONNECT_TIMEOUT_MS, () => {
      req.destroy(new StreamProxyError(504, 'Upstream media connection timed out.'))
    })

    const onAbort = () => {
      req.destroy(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    req.on('close', () => {
      signal?.removeEventListener('abort', onAbort)
    })
    req.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
    req.end()
  })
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

    const res = opts.fetchImpl
      ? await opts.fetchImpl(checked.url, {
          method: 'GET',
          headers: reqHeaders,
          redirect: 'manual',
          signal: opts.signal,
        })
      : await pinnedNodeFetch(checked.parsed, checked.addresses || [], reqHeaders, opts.signal)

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

    const cappedBody = enforceMaxStreamBytes(res.body, maxBytes)
    const wrappedResponse = new Response(cappedBody, {
      status: res.status,
      headers: res.headers,
    })

    return { response: wrappedResponse, finalUrl: checked.url }
  }

  throw new StreamProxyError(502, 'Too many upstream redirects.')
}
