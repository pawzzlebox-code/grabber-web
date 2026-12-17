// Pure, zero-dependency X / Twitter syndication & fxtwitter payload parser.
// Extracted so both `lib/downloads.ts` and `node --test` execute the exact same
// quote-tweet, vertical minor-dimension, and animated_gif formatting logic.

export type TweetVerifiedType = 'blue' | 'gold' | 'gray'

export interface TweetCardQuoteMeta {
  authorName: string
  authorHandle: string
  avatarUrl?: string
  verifiedType?: TweetVerifiedType
  createdAt?: string
  text: string
  translatedText?: string
  translatedFrom?: string
}

export interface TweetCardMeta {
  authorName: string
  authorHandle: string
  avatarUrl?: string
  verifiedType?: TweetVerifiedType
  createdAt?: string
  text: string
  translatedText?: string
  translatedFrom?: string
  replies?: number
  retweets?: number
  likes?: number
  quote?: TweetCardQuoteMeta
  /** True when the video belongs to the quoted tweet rather than the outer tweet. */
  videoInQuote?: boolean
  /** True once FxTwitter enrichment (retweets + Grok translation) has been applied. */
  enriched?: boolean
}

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
  tweetCard?: TweetCardMeta
  isGif?: boolean
}

const MAX_TWEET_TEXT_CHARS = 2000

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

export function sanitizeTweetAvatarUrl(rawUrl: unknown): string | undefined {
  if (!isTrustedTwitterCdnUrl(rawUrl)) return undefined
  // Upgrade low-res _normal (48px) / _bigger (73px) avatars to crisp _200x200 for 1080x1920 cards
  return rawUrl.trim().replace(/_(?:normal|bigger)(\.(?:jpe?g|png|webp))$/i, '_200x200$1')
}

export function cleanTweetBodyText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw
    // Strip trailing t.co media/quote links appended by Twitter
    .replace(/(?:\s*https:\/\/t\.co\/\w+)+\s*$/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

const NON_TRANSLATABLE_LANGS = new Set(['en', 'und', 'zxx', 'qme', 'qht', 'qst', 'art', 'qam', 'qct'])

export function isTranslatableLang(code: unknown): boolean {
  if (typeof code !== 'string') return false
  const clean = code.trim().toLowerCase()
  return Boolean(clean) && !NON_TRANSLATABLE_LANGS.has(clean)
}

export function languageDisplayName(code?: unknown, explicitName?: unknown): string | undefined {
  if (typeof explicitName === 'string' && explicitName.trim()) {
    return explicitName.trim().slice(0, 40)
  }
  if (typeof code !== 'string') return undefined
  const clean = code.trim().toLowerCase()
  if (!clean || NON_TRANSLATABLE_LANGS.has(clean)) return undefined
  try {
    const dn = new Intl.DisplayNames(['en'], { type: 'language' })
    const name = dn.of(clean)
    if (name && name.toLowerCase() !== clean) return name.slice(0, 40)
  } catch {}
  return undefined
}

export function extractFxTranslation(
  tw: any,
  originalText: string,
): { translatedText?: string; translatedFrom?: string } {
  const tr = tw?.translation
  if (!tr || typeof tr !== 'object') return {}
  const srcLang = typeof tr.source_lang === 'string' ? tr.source_lang.toLowerCase() : (typeof tw?.lang === 'string' ? tw.lang.toLowerCase() : '')
  if (srcLang === 'en') return {}
  const cleaned = cleanTweetBodyText(tr.text).slice(0, MAX_TWEET_TEXT_CHARS)
  if (!cleaned || cleaned.toLowerCase() === originalText.trim().toLowerCase()) return {}
  return {
    translatedText: cleaned,
    translatedFrom: languageDisplayName(srcLang, tr.source_lang_en),
  }
}

/**
 * Enrich a syndication-parsed TweetCardMeta with FxTwitter fields that
 * Twitter's syndication endpoint omits or truncates: exact `retweets` count,
 * full untruncated Note Tweet text (outer + quoted), and Grok English
 * `translation` for non-English tweets.
 */
export function mergeFxEnrichmentIntoCard(
  card: TweetCardMeta | undefined,
  fxTw: any,
): TweetCardMeta | undefined {
  if (!card || !fxTw || typeof fxTw !== 'object') return card
  const fxText = cleanTweetBodyText(fxTw.text).slice(0, MAX_TWEET_TEXT_CHARS)
  const fullText = fxText.length > card.text.length ? fxText : card.text
  const tr = extractFxTranslation(fxTw, fullText)
  const replies = typeof fxTw.replies === 'number' && fxTw.replies >= 0 ? fxTw.replies : card.replies
  const retweets = typeof fxTw.retweets === 'number' && fxTw.retweets >= 0 ? fxTw.retweets : card.retweets
  const likes = typeof fxTw.likes === 'number' && fxTw.likes >= 0 ? fxTw.likes : card.likes

  let quote = card.quote
  if (quote && fxTw.quote && typeof fxTw.quote === 'object') {
    const fxQuoteText = cleanTweetBodyText(fxTw.quote.text).slice(0, MAX_TWEET_TEXT_CHARS)
    const fullQuoteText = fxQuoteText.length > quote.text.length ? fxQuoteText : quote.text
    const qTr = extractFxTranslation(fxTw.quote, fullQuoteText)
    quote = {
      ...quote,
      text: fullQuoteText,
      translatedText: qTr.translatedText ?? quote.translatedText,
      translatedFrom: qTr.translatedFrom ?? quote.translatedFrom,
    }
  }

  return {
    ...card,
    text: fullText,
    replies,
    retweets,
    likes,
    translatedText: tr.translatedText ?? card.translatedText,
    translatedFrom: tr.translatedFrom ?? card.translatedFrom,
    quote,
    enriched: true,
  }
}

function parseSyndicationVerified(user: any): TweetVerifiedType | undefined {
  const vt = typeof user?.verified_type === 'string' ? user.verified_type.toLowerCase() : ''
  if (vt === 'business') return 'gold'
  if (vt === 'government') return 'gray'
  if (user?.is_blue_verified || user?.verified) return 'blue'
  return undefined
}

function buildSyndicationCardMeta(outer: any, videoInQuote: boolean): TweetCardMeta | undefined {
  if (!outer || typeof outer !== 'object') return undefined
  const u = outer.user || {}
  const authorHandle = u.screen_name ? `@${String(u.screen_name).replace(/^@/, '')}` : ''
  const authorName = (typeof u.name === 'string' && u.name.trim()) ? u.name.trim() : (authorHandle.replace(/^@/, '') || 'X User')
  if (!authorHandle && !authorName) return undefined

  let quote: TweetCardQuoteMeta | undefined
  const q = outer.quoted_tweet
  if (q && typeof q === 'object' && q.__typename !== 'TweetTombstone') {
    const qu = q.user || {}
    const qHandle = qu.screen_name ? `@${String(qu.screen_name).replace(/^@/, '')}` : ''
    const qName = (typeof qu.name === 'string' && qu.name.trim()) ? qu.name.trim() : (qHandle.replace(/^@/, '') || 'X User')
    quote = {
      authorName: qName.slice(0, 80),
      authorHandle: qHandle.slice(0, 50),
      avatarUrl: sanitizeTweetAvatarUrl(qu.profile_image_url_https),
      verifiedType: parseSyndicationVerified(qu),
      createdAt: typeof q.created_at === 'string' ? q.created_at : undefined,
      text: cleanTweetBodyText(q.text).slice(0, MAX_TWEET_TEXT_CHARS),
    }
  }

  return {
    authorName: authorName.slice(0, 80),
    authorHandle: authorHandle.slice(0, 50),
    avatarUrl: sanitizeTweetAvatarUrl(u.profile_image_url_https),
    verifiedType: parseSyndicationVerified(u),
    createdAt: typeof outer.created_at === 'string' ? outer.created_at : undefined,
    text: cleanTweetBodyText(outer.text).slice(0, MAX_TWEET_TEXT_CHARS),
    replies: typeof outer.conversation_count === 'number' && outer.conversation_count >= 0 ? outer.conversation_count : undefined,
    retweets: typeof outer.retweet_count === 'number' && outer.retweet_count >= 0 ? outer.retweet_count : undefined,
    likes: typeof outer.favorite_count === 'number' && outer.favorite_count >= 0 ? outer.favorite_count : undefined,
    quote,
    videoInQuote: videoInQuote || undefined,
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
  let videoInQuote = false
  let videoMedia = collectVideos(data)
  if (videoMedia.length === 0 && data.quoted_tweet && data.quoted_tweet.__typename !== 'TweetTombstone') {
    const quotedVideos = collectVideos(data.quoted_tweet)
    if (quotedVideos.length > 0) {
      targetTweet = data.quoted_tweet
      videoMedia = quotedVideos
      videoInQuote = true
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
    const tweetCard = buildSyndicationCardMeta(data, videoInQuote)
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
      tweetCard,
      ...(isGif ? { isGif: true } : {}),
    })
  }

  return videos.length > 0 ? videos : 'fallback_fx'
}
