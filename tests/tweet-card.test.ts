import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  languageDisplayName,
  mergeFxEnrichmentIntoCard,
  parseSyndicationTweetPayload,
  sanitizeTweetAvatarUrl,
} from '../lib/twitter-fast.ts'
import {
  computeTweetCardBitrate,
  formatCompactCount,
  formatRelativeTweetAge,
  wrapMeasuredLines,
  wrapMeasuredLinesInfo,
} from '../lib/tweet-card-renderer.ts'

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('sanitizeTweetAvatarUrl accepts trusted pbs.twimg.com avatars and upgrades _normal to _200x200', () => {
  assert.equal(
    sanitizeTweetAvatarUrl('https://pbs.twimg.com/profile_images/12345/avatar_normal.jpg'),
    'https://pbs.twimg.com/profile_images/12345/avatar_200x200.jpg',
  )
  assert.equal(
    sanitizeTweetAvatarUrl('https://pbs.twimg.com/profile_images/12345/avatar_bigger.png'),
    'https://pbs.twimg.com/profile_images/12345/avatar_200x200.png',
  )
  assert.equal(sanitizeTweetAvatarUrl('https://evil.example.com/avatar_normal.jpg'), undefined)
  assert.equal(sanitizeTweetAvatarUrl('http://127.0.0.1/avatar.jpg'), undefined)
  assert.equal(sanitizeTweetAvatarUrl(''), undefined)
})

test('parseSyndicationTweetPayload populates tweetCard metadata for outer video + quoted tweet', () => {
  const payload = {
    text: 'stop the count https://t.co/abc123',
    created_at: '2026-12-16T05:00:00.000Z',
    favorite_count: 3342,
    conversation_count: 53,
    retweet_count: 259,
    user: {
      name: 'tenso',
      screen_name: 'distributedkv',
      profile_image_url_https: 'https://pbs.twimg.com/profile_images/111/tenso_normal.jpg',
      is_blue_verified: true,
    },
    mediaDetails: [
      {
        type: 'video',
        media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/999/pu/img/thumb.jpg',
        video_info: {
          duration_millis: 12000,
          variants: [
            {
              content_type: 'video/mp4',
              bitrate: 2176000,
              url: 'https://video.twimg.com/ext_tw_video/999/pu/vid/avc1/1280x720/clip.mp4',
            },
          ],
        },
      },
    ],
    quoted_tweet: {
      text: 'BREAKING: Major announcement today https://t.co/quoted1',
      created_at: '2026-12-16T04:00:00.000Z',
      user: {
        name: 'Polymarket',
        screen_name: 'Polymarket',
        profile_image_url_https: 'https://pbs.twimg.com/profile_images/222/poly_normal.png',
        verified_type: 'Business',
      },
    },
  }

  const parsed = parseSyndicationTweetPayload(payload, '2001234567890', 'https://x.com/distributedkv/status/2001234567890')
  assert.ok(Array.isArray(parsed) && parsed.length === 1, 'should parse outer video payload')
  const card = parsed[0].tweetCard
  assert.ok(card, 'should populate tweetCard metadata')
  assert.equal(card.authorName, 'tenso')
  assert.equal(card.authorHandle, '@distributedkv')
  assert.equal(card.avatarUrl, 'https://pbs.twimg.com/profile_images/111/tenso_200x200.jpg')
  assert.equal(card.verifiedType, 'blue')
  assert.equal(card.text, 'stop the count')
  assert.equal(card.replies, 53)
  assert.equal(card.retweets, 259)
  assert.equal(card.likes, 3342)
  assert.equal(card.videoInQuote, undefined)
  assert.ok(card.quote, 'should include quoted tweet card metadata')
  assert.equal(card.quote.authorName, 'Polymarket')
  assert.equal(card.quote.authorHandle, '@Polymarket')
  assert.equal(card.quote.verifiedType, 'gold')
  assert.equal(card.quote.text, 'BREAKING: Major announcement today')
})

test('parseSyndicationTweetPayload marks videoInQuote when video belongs to quoted_tweet', () => {
  const payload = {
    text: 'look at this clip',
    created_at: '2026-12-16T06:00:00.000Z',
    favorite_count: 120,
    user: {
      name: 'Commenter',
      screen_name: 'commenter',
      profile_image_url_https: 'https://pbs.twimg.com/profile_images/333/c_normal.jpg',
    },
    quoted_tweet: {
      text: 'original clip here https://t.co/xyz',
      created_at: '2026-12-16T01:00:00.000Z',
      user: {
        name: 'Creator',
        screen_name: 'creator',
        profile_image_url_https: 'https://pbs.twimg.com/profile_images/444/cr_normal.jpg',
        is_blue_verified: true,
      },
      mediaDetails: [
        {
          type: 'video',
          media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/888/pu/img/thumb.jpg',
          video_info: {
            duration_millis: 8000,
            variants: [
              {
                content_type: 'video/mp4',
                bitrate: 832000,
                url: 'https://video.twimg.com/ext_tw_video/888/pu/vid/avc1/640x360/clip.mp4',
              },
            ],
          },
        },
      ],
    },
  }

  const parsed = parseSyndicationTweetPayload(payload, '2009999999999', 'https://x.com/commenter/status/2009999999999')
  assert.ok(Array.isArray(parsed) && parsed.length === 1)
  const card = parsed[0].tweetCard
  assert.ok(card)
  assert.equal(card.videoInQuote, true)
  assert.equal(card.authorHandle, '@commenter')
  assert.equal(card.quote?.authorHandle, '@creator')
  assert.equal(card.quote?.text, 'original clip here')
})

test('tweet-card-renderer formatting helpers match X conventions', () => {
  assert.equal(formatCompactCount(0), '')
  assert.equal(formatCompactCount(53), '53')
  assert.equal(formatCompactCount(259), '259')
  assert.equal(formatCompactCount(3340), '3.3K')
  assert.equal(formatCompactCount(12_400), '12K')
  assert.equal(formatCompactCount(1_540_000), '1.5M')

  const now = Date.parse('2026-12-16T20:00:00.000Z')
  assert.equal(formatRelativeTweetAge('2026-12-16T19:59:15.000Z', now), '45s')
  assert.equal(formatRelativeTweetAge('2026-12-16T19:40:00.000Z', now), '20m')
  assert.equal(formatRelativeTweetAge('2026-12-16T05:00:00.000Z', now), '15h')
  assert.equal(formatRelativeTweetAge('2026-12-14T20:00:00.000Z', now), '2d')
  assert.equal(formatRelativeTweetAge('2026-11-05T12:00:00.000Z', now), 'Nov 5')

  const monoMeasure = (s: string) => s.length * 10
  const wrapped = wrapMeasuredLines('stop the count\nsecond line is much longer than ten chars', 120, monoMeasure, 3)
  assert.equal(wrapped[0], 'stop the')
  assert.equal(wrapped.length, 3)
  assert.ok(wrapped[2].endsWith('…'), 'should ellipsize when exceeding maxLines')

  // Source-matched VBR bitrate prevents 6 Mbps / 90 MB bloat on 2-minute Tweet Cards
  assert.equal(computeTweetCardBitrate(undefined), 1_500_000)
  assert.equal(computeTweetCardBitrate(400_000), 850_000)
  assert.equal(computeTweetCardBitrate(1_200_000), 1_260_000)
  assert.equal(computeTweetCardBitrate(8_000_000), 2_000_000)
})

test('mergeFxEnrichmentIntoCard populates reposts and Grok translation for non-English tweets', () => {
  assert.equal(languageDisplayName('es'), 'Spanish')
  assert.equal(languageDisplayName('ja'), 'Japanese')
  assert.equal(languageDisplayName('en'), undefined)

  const base = {
    authorName: 'Fénix',
    authorHandle: '@fenniixx_',
    text: 'hola mundo...',
    replies: 39,
    likes: 14000,
    quote: {
      authorName: 'The Kobeissi Letter',
      authorHandle: '@KobeissiLetter',
      text: 'BREAKING: short truncated preview....',
    },
  }
  const enriched = mergeFxEnrichmentIntoCard(base, {
    lang: 'es',
    text: 'hola mundo completo sin recortar',
    replies: 39,
    retweets: 2500,
    likes: 14200,
    translation: {
      text: 'hello full untruncated world https://t.co/xyz',
      source_lang: 'es',
      target_lang: 'en',
      source_lang_en: '',
      provider: 'grok',
    },
    quote: {
      text: 'BREAKING: full 4-paragraph Note Tweet text that is much longer than the truncated syndication preview.',
    },
  })
  assert.ok(enriched)
  assert.equal(enriched.text, 'hola mundo completo sin recortar')
  assert.equal(enriched.retweets, 2500)
  assert.equal(enriched.likes, 14200)
  assert.equal(enriched.translatedText, 'hello full untruncated world')
  assert.equal(enriched.translatedFrom, 'Spanish')
  assert.equal(
    enriched.quote?.text,
    'BREAKING: full 4-paragraph Note Tweet text that is much longer than the truncated syndication preview.',
  )
})

test('wrapMeasuredLinesInfo reports truncation cleanly for adaptive long tweets', () => {
  const mono = (s: string) => s.length * 10
  const full = wrapMeasuredLinesInfo('line one\n\nline two', 200, mono, 10, false)
  assert.equal(full.truncated, false)
  assert.deepEqual(full.lines, ['line one', '', 'line two'])

  const clipped = wrapMeasuredLinesInfo('one two three four five six seven eight', 80, mono, 2, false)
  assert.equal(clipped.truncated, true)
  assert.equal(clipped.lines.length, 2)
})

test('WebCodecs worker and GrabberApp cleanly wire Tweet Card rendering and blob cleanup', () => {
  const processorSrc = fs.readFileSync(path.join(WEB_ROOT, 'lib/webcodecs-processor.ts'), 'utf8')
  assert.match(processorSrc, /renderTweetCardBackdrop/)
  assert.match(processorSrc, /traceRoundedRect/)
  assert.match(processorSrc, /tweetCard\?: TweetCardRenderOptions/)

  const rendererSrc = fs.readFileSync(path.join(WEB_ROOT, 'lib/tweet-card-renderer.ts'), 'utf8')
  assert.match(rendererSrc, /SVG_REPOST_24/)
  assert.match(rendererSrc, /drawGrokIcon/)
  assert.match(rendererSrc, /Translated from/)
  assert.match(rendererSrc, /Show more/)

  const appSrc = fs.readFileSync(path.join(WEB_ROOT, 'app/components/GrabberApp.tsx'), 'utf8')
  assert.match(appSrc, /autoTweetCard:\s*false/)
  assert.match(appSrc, /tweetCardStats:\s*true/)
  assert.match(appSrc, /translateTweetCard:\s*true/)
  assert.match(appSrc, /expandTweetText:\s*true/)
  assert.match(appSrc, /handleRenderTweetCard/)
  assert.match(appSrc, /handleRestoreOriginal/)
  assert.match(appSrc, /rawFileCache\.current = \{\}/)
  assert.match(appSrc, /delete rawFileCache\.current\[id\]/)
})
