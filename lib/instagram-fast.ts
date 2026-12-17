// Pure, SSRF-hardened Instagram public embed fast-path parser.
//
// Instagram blocks anonymous `/api/v1/media/.../info/` requests from datacenter
// IPs with HTTP 401, but public `/p/<shortcode>/embed/captioned/` pages still
// expose `gql_data.shortcode_media` (full-resolution single photos, multi-slide
// carousels, and embedded videos) directly without cookies or proxies.

export interface ParsedInstagramMediaItem {
  url: string
  kind: 'photo' | 'video'
  width?: number
  height?: number
}

export interface ParsedInstagramPost {
  shortcode: string
  author?: string
  caption?: string
  items: ParsedInstagramMediaItem[]
}

const SHORTCODE_PATH_RE = /^\/(?:[A-Za-z0-9._-]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]{5,32})(?:\/|$)/i
const SAFE_HOST_RE = /^[a-z0-9.-]+$/

/**
 * Extract an Instagram post/reel shortcode from a standard instagram.com URL.
 * Strictly validates hostname and shortcode format so callers can construct a
 * fixed `https://www.instagram.com/p/<shortcode>/embed/captioned/` request with
 * zero SSRF surface.
 */
export function extractInstagramShortcode(
  rawUrl: string,
): { shortcode: string; kind: 'p' | 'reel' | 'tv' } | null {
  try {
    const u = new URL((rawUrl || '').trim())
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    if (u.username || u.password) return null
    const host = u.hostname.toLowerCase()
    if (host !== 'instagram.com' && host !== 'www.instagram.com' && host !== 'm.instagram.com') {
      return null
    }
    const m = u.pathname.match(SHORTCODE_PATH_RE)
    if (!m) return null
    const rawKind = m[1].toLowerCase()
    const kind: 'p' | 'reel' | 'tv' = rawKind === 'p' ? 'p' : rawKind === 'tv' ? 'tv' : 'reel'
    return { shortcode: m[2], kind }
  } catch {
    return null
  }
}

/**
 * Strict allowlist check for Instagram/Meta CDN media URLs.
 */
export function isTrustedInstagramCdnUrl(rawUrl: string): boolean {
  try {
    const u = new URL((rawUrl || '').trim())
    if (u.protocol !== 'https:') return false
    if (u.username || u.password || u.port) return false
    const host = u.hostname.toLowerCase()
    if (!SAFE_HOST_RE.test(host)) return false
    return host.endsWith('.cdninstagram.com') || host.endsWith('.fbcdn.net')
  } catch {
    return false
  }
}

function unescapeHtmlAttr(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function pickBestDisplayUrl(node: any): string | null {
  const resources = Array.isArray(node?.display_resources) ? node.display_resources : []
  let bestUrl: string | null = null
  let bestWidth = -1
  for (const r of resources) {
    if (typeof r?.src === 'string' && isTrustedInstagramCdnUrl(r.src)) {
      const w = typeof r.config_width === 'number' ? r.config_width : 0
      if (w >= bestWidth) {
        bestWidth = w
        bestUrl = r.src
      }
    }
  }
  if (bestUrl) return bestUrl
  if (typeof node?.display_url === 'string' && isTrustedInstagramCdnUrl(node.display_url)) {
    return node.display_url
  }
  return null
}

function nodeToMediaItem(node: any): ParsedInstagramMediaItem | null {
  if (!node || typeof node !== 'object') return null
  const width = typeof node.dimensions?.width === 'number' ? node.dimensions.width : undefined
  const height = typeof node.dimensions?.height === 'number' ? node.dimensions.height : undefined

  if (node.is_video && typeof node.video_url === 'string' && isTrustedInstagramCdnUrl(node.video_url)) {
    return { url: node.video_url, kind: 'video', width, height }
  }
  const photoUrl = pickBestDisplayUrl(node)
  if (photoUrl) {
    return { url: photoUrl, kind: 'photo', width, height }
  }
  return null
}

/**
 * Parse Instagram `/embed/captioned/` HTML into a structured media list.
 * Supports `GraphSidecar` carousels, `GraphImage` single photos, and `GraphVideo`
 * posts, plus an `EmbeddedMediaImage` HTML fallback for single-image embeds.
 */
export function parseInstagramEmbedHtml(html: string, fallbackShortcode = ''): ParsedInstagramPost | null {
  if (!html || typeof html !== 'string') return null

  // Primary path: full `contextJSON` -> `gql_data.shortcode_media`
  const ctxMatch = html.match(/"contextJSON":("(?:[^"\\]|\\.)*")/)
  if (ctxMatch) {
    try {
      const innerStr = JSON.parse(ctxMatch[1])
      const ctx = typeof innerStr === 'string' ? JSON.parse(innerStr) : innerStr
      const media = ctx?.gql_data?.shortcode_media
      if (media && typeof media === 'object') {
        const shortcode = typeof media.shortcode === 'string' && media.shortcode ? media.shortcode : fallbackShortcode
        const rawUser = typeof media.owner?.username === 'string' ? media.owner.username.trim() : ''
        const author = rawUser ? `@${rawUser.replace(/^@/, '')}` : undefined
        const caption = typeof media.edge_media_to_caption?.edges?.[0]?.node?.text === 'string'
          ? media.edge_media_to_caption.edges[0].node.text.trim()
          : undefined

        const items: ParsedInstagramMediaItem[] = []
        const seen = new Set<string>()
        const edges = Array.isArray(media.edge_sidecar_to_children?.edges)
          ? media.edge_sidecar_to_children.edges
          : []

        if (edges.length > 0) {
          for (const edge of edges) {
            const item = nodeToMediaItem(edge?.node)
            if (item && !seen.has(item.url)) {
              seen.add(item.url)
              items.push(item)
            }
          }
        } else {
          const single = nodeToMediaItem(media)
          if (single) items.push(single)
        }

        if (items.length > 0) {
          return { shortcode, author, caption, items }
        }
      }
    } catch {
      // Fall through to HTML img fallback
    }
  }

  // Secondary fallback: single EmbeddedMediaImage tag in embed HTML
  const imgMatch =
    html.match(/<img[^>]+class="[^"]*EmbeddedMediaImage[^"]*"[^>]+src="([^"]+)"/i) ||
    html.match(/<img[^>]+src="([^"]+)"[^>]+class="[^"]*EmbeddedMediaImage[^"]*"/i)
  if (imgMatch) {
    const candidate = unescapeHtmlAttr(imgMatch[1])
    if (isTrustedInstagramCdnUrl(candidate)) {
      const userMatch = html.match(/<span[^>]+class="[^"]*UsernameText[^"]*"[^>]*>([^<]+)<\/span>/i)
      const rawUser = userMatch ? userMatch[1].trim() : ''
      return {
        shortcode: fallbackShortcode,
        author: rawUser ? `@${rawUser.replace(/^@/, '')}` : undefined,
        items: [{ url: candidate, kind: 'photo' }],
      }
    }
  }

  return null
}

/**
 * Fetch and parse a public Instagram embed page directly from instagram.com.
 * Uses `redirect: 'manual'` so Instagram can never redirect to an untrusted host.
 */
export async function fetchInstagramEmbedPost(
  rawUrl: string,
  timeoutMs = 8000,
  signal?: AbortSignal,
): Promise<ParsedInstagramPost | null> {
  const parsed = extractInstagramShortcode(rawUrl)
  if (!parsed) return null

  const embedUrl = `https://www.instagram.com/p/${parsed.shortcode}/embed/captioned/`
  const ac = new AbortController()
  const onAbort = () => ac.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => ac.abort(), timeoutMs)

  try {
    const res = await fetch(embedUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: ac.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    })
    if (!res.ok) return null
    const ct = (res.headers.get('content-type') || '').toLowerCase()
    if (!ct.includes('text/html')) return null
    const html = await res.text()
    return parseInstagramEmbedHtml(html, parsed.shortcode)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
