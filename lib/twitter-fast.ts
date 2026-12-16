// Pure, zero-dependency X / Twitter syndication & fxtwitter payload parser.
// Extracted so both `lib/downloads.ts` and `node --test` execute the exact same
// quote-tweet, vertical minor-dimension, and animated_gif formatting logic.

export interface ParsedTwitterFormat {
  formatId: string
  label: string
  ext: string
  filesize?: number
  best?: boolean
  directUrl?: string
  streamToken?: string
}

export interface ParsedTwitterVideo {
  id: string
  title: string
  thumbnail: string
  duration: number
  formats: ParsedTwitterFormat[]
  url: string
  playlistIndex?: number
  uploader?: string
  uploadDate?: string
}

const STD_HEIGHTS = [144, 240, 360, 480, 540, 720, 1080, 1440, 2160, 4320]

/**
 * Verify that an X/Twitter direct media URL points strictly to Twitter's official
 * `video.twimg.com` / `*.twimg.com` HTTPS CDN (HIGH-03: prevents third-party
 * `api.fxtwitter.com` payloads from smuggling arbitrary origins into `mintStreamToken`).
 */
export function isTrustedTwitterCdnUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  try {
    const u = new URL(rawUrl.trim())
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return false
    const host = u.hostname.toLowerCase().replace(/\.$/, '')
    return host === 'video.twimg.com' || host.endsWith('.twimg.com')
  } catch {
    return false
  }
}

export function displayHeight(h: number): string {
  for (const s of STD_HEIGHTS) {
    if (Math.abs(h - s) / s <= 0.05) return `${s}p`
  }
  return `${Math.round(h / 10) * 10}p`
}

export function parseVariantDimensions(variantUrl: string): { minorDim: number; rawHeight: number } {
  const m = /\/(\d{2,4})x(\d{2,4})\//.exec(variantUrl)
  if (!m) return { minorDim: 0, rawHeight: 0 }
  const w = parseInt(m[1], 10) || 0
  const h = parseInt(m[2], 10) || 0
  const minorDim = w > 0 && h > 0 ? Math.min(w, h) : (h || w)
  return { minorDim, rawHeight: h || minorDim }
}

/**
 * Parse a `cdn.syndication.twimg.com/tweet-result` JSON payload:
 *   - `'fallback_fx'` when tombstoned, missing media, or quote-tombstoned
 *   - `'no_video'` when the tweet (or quoted tweet) is photo-only
 *   - `ParsedTwitterVideo[]` when video / animated_gif variants are resolved
 */
export function parseSyndicationTweetPayload(
  data: any,
  tweetId: string,
  url: string,
): ParsedTwitterVideo[] | 'no_video' | 'fallback_fx' {
  if (!data || data.__typename === 'TweetTombstone') {
    return 'fallback_fx'
  }

  const collectVideos = (t: any): any[] => {
    const list: any[] = Array.isArray(t?.mediaDetails) ? t.mediaDetails : []
    return list.filter((m) => m && (m.type === 'video' || m.type === 'animated_gif'))
  }
  const hasTweetPhotos = (t: any): boolean => {
    const list: any[] = Array.isArray(t?.mediaDetails) ? t.mediaDetails : []
    return list.some((m) => m?.type === 'photo') || (Array.isArray(t?.photos) && t.photos.length > 0)
  }

  let targetTweet = data
  let videoMedia = collectVideos(data)
  if (videoMedia.length === 0 && data.quoted_tweet && data.quoted_tweet.__typename !== 'TweetTombstone') {
    const quotedVideos = collectVideos(data.quoted_tweet)
    if (quotedVideos.length > 0) {
      targetTweet = data.quoted_tweet
      videoMedia = quotedVideos
    }
  }

  if (videoMedia.length === 0) {
    if (
      data.quoted_tweet &&
      (data.quoted_tweet.__typename === 'TweetTombstone' ||
        (!Array.isArray(data.quoted_tweet.mediaDetails) && !hasTweetPhotos(data) && !hasTweetPhotos(data.quoted_tweet)))
    ) {
      return 'fallback_fx'
    }
    if (hasTweetPhotos(data) || hasTweetPhotos(data.quoted_tweet)) {
      return 'no_video'
    }
    return 'fallback_fx'
  }

  const screenName = targetTweet.user?.screen_name
    ? `@${String(targetTweet.user.screen_name).replace(/^@/, '')}`
    : undefined
  const uploader = screenName || targetTweet.user?.name || undefined
  const rawText = typeof targetTweet.text === 'string'
    ? targetTweet.text.replace(/\s*https:\/\/t\.co\/\w+\s*$/g, '').trim()
    : ''
  let uploadDate: string | undefined
  if (typeof targetTweet.created_at === 'string') {
    const d = new Date(targetTweet.created_at)
    if (!Number.isNaN(d.getTime())) {
      uploadDate = d.toISOString().slice(0, 10).replace(/-/g, '')
    }
  }

  const videos: ParsedTwitterVideo[] = []
  for (let i = 0; i < videoMedia.length; i++) {
    const m = videoMedia[i]
    const isGif = m.type === 'animated_gif'
    const origW = typeof m.original_info?.width === 'number' ? m.original_info.width : 0
    const origH = typeof m.original_info?.height === 'number' ? m.original_info.height : 0
    const origMinor = origW > 0 && origH > 0 ? Math.min(origW, origH) : (origH || origW)

    const variants: any[] = Array.isArray(m.video_info?.variants) ? m.video_info.variants : []
    const mp4s = variants
      .filter((v) => v && v.content_type === 'video/mp4' && isTrustedTwitterCdnUrl(v.url))
      .map((v) => {
        const parsed = parseVariantDimensions(v.url)
        // Use m.original_info ONLY when /WxH/ is absent from the variant URL (e.g. tweet_video GIFs)
        const minorDim = parsed.minorDim > 0 ? parsed.minorDim : origMinor
        const rawHeight = parsed.rawHeight > 0 ? parsed.rawHeight : (origH || minorDim)
        return {
          url: v.url as string,
          bitrate: typeof v.bitrate === 'number' ? v.bitrate : 0,
          minorDim,
          rawHeight,
        }
      })
      .sort((a, b) => (b.minorDim - a.minorDim) || (b.bitrate - a.bitrate))

    if (mp4s.length === 0) return 'fallback_fx'

    const seen = new Set<string>()
    const formats: ParsedTwitterFormat[] = []
    for (const v of mp4s) {
      if (isGif || v.minorDim >= 360) {
        const label = isGif
          ? (v.minorDim > 0 ? `GIF · ${v.minorDim}p` : 'GIF')
          : displayHeight(v.minorDim)
        if (!seen.has(label)) {
          seen.add(label)
          formats.push({
            formatId: v.rawHeight > 0 ? `b[height<=${v.rawHeight}]` : 'b',
            label,
            ext: 'mp4',
            directUrl: v.url,
          })
        }
      }
    }
    if (formats.length > 0) {
      formats[0] = { ...formats[0], formatId: 'b', best: true, directUrl: mp4s[0].url }
    } else {
      const fallbackLabel = mp4s[0].minorDim > 0 ? displayHeight(mp4s[0].minorDim) : 'Best Quality'
      formats.push({
        formatId: 'b',
        label: fallbackLabel,
        ext: 'mp4',
        best: true,
        directUrl: mp4s[0].url,
      })
    }

    const durMs = typeof m.video_info?.duration_millis === 'number' ? m.video_info.duration_millis : 0
    const cleanTitle = rawText || (screenName ? `${screenName} video` : `X video ${i + 1}`)
    videos.push({
      id: videoMedia.length > 1 ? `${tweetId}_${i + 1}` : tweetId,
      title: cleanTitle.slice(0, 180),
      thumbnail: typeof m.media_url_https === 'string' ? m.media_url_https : '',
      duration: durMs > 0 ? Math.round(durMs / 1000) : 0,
      formats,
      url,
      playlistIndex: videoMedia.length > 1 ? i + 1 : undefined,
      uploader,
      uploadDate,
    })
  }

  return videos.length > 0 ? videos : 'fallback_fx'
}
