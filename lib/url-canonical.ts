// Canonicalizes media URLs for infoCache deduplication (Phase 3A).
// Strips ephemeral tracking/share params so viral links shared with different
// `?si=`, `?igsh=`, `?t=`, or `youtu.be` vs `youtube.com` variants hit cache
// instead of burning upstream requests.

const TRACKING_PARAMS = new Set([
  'si',
  'igsh',
  'igshid',
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'feature',
  'pp',
  't',
  's',
  'a',
  'twclid',
  'ref',
  'ref_src',
  'ref_url',
  'sender_device',
  'is_from_webapp',
  'is_copy_url',
  'web_id',
  'share_id',
  'app',
])

function isTrackingParam(key: string): boolean {
  const lower = key.toLowerCase()
  return TRACKING_PARAMS.has(lower) || lower.startsWith('utm_')
}

export function canonicalizeCacheUrl(raw: string): string {
  try {
    const u = new URL(raw.trim())
    const host = u.hostname.toLowerCase().replace(/^(www|m|mobile)\./, '')

    // Normalize YouTube short links & mobile watch links to one canonical form
    if (host === 'youtu.be') {
      const id = u.pathname.split('/').filter(Boolean)[0]
      if (id) return `https://youtube.com/watch?v=${encodeURIComponent(id)}`
    }
    if (host === 'youtube.com' || host === 'music.youtube.com') {
      if (u.pathname === '/watch') {
        const v = u.searchParams.get('v')
        if (v) return `https://youtube.com/watch?v=${encodeURIComponent(v)}`
      }
      const shortsMatch = /^\/shorts\/([^/?#]+)/.exec(u.pathname)
      if (shortsMatch) {
        return `https://youtube.com/shorts/${encodeURIComponent(shortsMatch[1])}`
      }
    }

    // Normalize twitter.com / x.com aliases & collapse all status URLs to /i/status/<id>
    const normHost = (host === 'twitter.com' || host === 'fxtwitter.com' || host === 'vxtwitter.com' || host === 'fixupx.com')
      ? 'x.com'
      : host
    if (normHost === 'x.com') {
      const statusMatch = /\/status(?:es)?\/(\d+)/i.exec(u.pathname)
      if (statusMatch) {
        return `https://x.com/i/status/${statusMatch[1]}`
      }
    }

    // Strip tracking params & sort remaining params for deterministic keys
    const kept: Array<[string, string]> = []
    u.searchParams.forEach((value, key) => {
      if (!isTrackingParam(key)) kept.push([key, value])
    })
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))

    const pathname = u.pathname.replace(/\/+$/, '') || '/'
    const query = kept.length
      ? '?' + kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
      : ''

    return `${u.protocol}//${normHost}${u.port ? `:${u.port}` : ''}${pathname}${query}`
  } catch {
    return raw.trim()
  }
}
