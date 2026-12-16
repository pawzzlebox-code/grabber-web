import type { Metadata } from 'next'

export const SITE_URL = 'https://downloadanyvideo.click'
export const SITE_NAME = 'Grabber'

export interface SeoFaqItem {
  q: string
  a: string
}

export interface SeoLandingSpec {
  slug: string
  navLabel: string
  title: string
  description: string
  keywords: string[]
  h1: string
  intro: string
  highlights: string[]
  steps: { title: string; detail: string }[]
  faqs: SeoFaqItem[]
}

export const SEO_PAGES: Record<string, SeoLandingSpec> = {
  'tweet-card': {
    slug: 'tweet-card',
    navLabel: 'Tweet Card 9:16',
    title: 'X Tweet Card Video Maker (9:16) — Turn Tweets Into Reels & TikToks',
    description:
      'Turn any X (Twitter) video or quote tweet into a 1:1 dark-mode 9:16 Tweet Card MP4 with repost counts, Grok English translation, and full Note Tweets. Runs privately on your device with zero watermark.',
    keywords: [
      'tweet card video maker',
      'x tweet card 9:16',
      'turn tweet video into reel',
      'twitter quote tweet video card',
      'save tweet with text and video',
      'x video to tiktok 9:16',
    ],
    h1: 'X Tweet Card Video Maker (9:16)',
    intro:
      'Wrap any X (Twitter) video, GIF, or quote tweet inside a crisp 1080×1920 dark-mode X card ready for Reels, TikTok, Shorts, and Stories. Everything renders locally in your browser with zero watermark.',
    highlights: [
      '1:1 X iOS dark-mode replica with avatar, verified badge, blue hashtags, and engagement bar',
      'Supports quote tweets (video in outer post or inside the quoted tweet)',
      'Auto-translates non-English posts via X Grok and expands long Note Tweets',
      '100% watermark-free MP4 encoded on your device and saved straight to iPhone Photos',
    ],
    steps: [
      {
        title: 'Paste any X / Twitter video link',
        detail: 'Tap Paste or enter the tweet URL and hit Fetch. Grabber downloads the HD video directly from X.',
      },
      {
        title: 'Tap Tweet Card (9:16)',
        detail: 'Your device composites the exact dark-mode X card around the live video with zero re-download.',
      },
      {
        title: 'Save straight to iPhone Photos or Files',
        detail: 'Tap Save to Photos on iPhone or Save file on desktop — ready to post anywhere.',
      },
    ],
    faqs: [
      {
        q: 'Does Grabber add a watermark to 9:16 Tweet Cards?',
        a: 'No. Every Tweet Card video is 100% clean and watermark-free.',
      },
      {
        q: 'Can I hide the likes/reposts bar or turn off translation?',
        a: 'Yes. Open Settings → X Tweet Card to toggle Show Stats Bar, Auto-Translate, Full Long Tweets, or Auto Tweet Card.',
      },
      {
        q: 'Does it work with quote tweets and long Note Tweets?',
        a: 'Yes. Grabber renders both outer-tweet videos quoting another post and videos inside a quoted tweet, and smartly scales long multi-paragraph Note Tweets.',
      },
      {
        q: 'Why is the video file lightweight?',
        a: 'Grabber matches your source video bitrate with variable-bitrate H.264 encoding so 1080×1920 text stays razor-sharp without bloated file sizes.',
      },
    ],
  },

  'x-video-downloader': {
    slug: 'x-video-downloader',
    navLabel: 'X / Twitter',
    title: 'X (Twitter) Video & GIF Downloader — Save to iPhone Photos',
    description:
      'Download HD X (Twitter) videos, GIFs, and quote-tweet clips directly to iPhone Photos or desktop MP4. Automatic iOS compatibility fixing, fast direct CDN speed, and 1-tap 9:16 Tweet Cards.',
    keywords: [
      'x video downloader',
      'twitter video downloader iphone',
      'save twitter gif to iphone photos',
      'download quote tweet video',
      'save x video camera roll',
    ],
    h1: 'X (Twitter) Video & GIF Downloader',
    intro:
      'Save X videos, animated GIFs, and quote-tweet clips in original HD quality — automatically checked and converted on-device when needed so iPhone Photos imports every clip cleanly.',
    highlights: [
      'Fixes broken X GIFs and full-range color profiles so iPhone Photos never rejects them',
      'Fast direct CDN downloads with automatic high-speed stream fallback if your ISP throttles X',
      'Works on standard video tweets, animated GIFs, multi-video posts, and quote tweets',
      'Optional 1-tap 9:16 Tweet Card mode right on every finished X video',
    ],
    steps: [
      {
        title: 'Copy the X post link',
        detail: 'Tap Share → Copy Link on any X (Twitter) video, GIF, or quote tweet.',
      },
      {
        title: 'Paste and Fetch',
        detail: 'Grabber resolves every available MP4 resolution in under a second.',
      },
      {
        title: 'Save to Photos or Desktop',
        detail: 'Tap Save to Photos on iPhone (uses native iOS Share Sheet) or Save file on desktop.',
      },
    ],
    faqs: [
      {
        q: 'Why do X GIFs fail to save on other downloaders?',
        a: 'X serves GIFs as audio-less iso5 MP4s that iOS Photos often refuses to import. Grabber detects incompatible MP4 headers and re-encodes them cleanly on your device.',
      },
      {
        q: 'Can I save a video inside a quote tweet?',
        a: 'Yes. Paste the outer tweet link and Grabber automatically detects and grabs the video from the quoted tweet.',
      },
      {
        q: 'Does it work on iPhone Safari without installing an app?',
        a: 'Yes. Add Grabber to your iPhone Home Screen in Safari or connect the 1-tap Apple Share Sheet Shortcut.',
      },
    ],
  },

  'iphone-video-downloader': {
    slug: 'iphone-video-downloader',
    navLabel: 'iPhone Photos',
    title: 'Save Videos Directly to iPhone Photos + 1-Tap Apple Shortcut',
    description:
      'Download videos and photos from X, Instagram, TikTok, and more straight into iPhone Camera Roll (Photos app) with automatic iOS H.264 compatibility and a 1-tap Share Sheet Shortcut.',
    keywords: [
      'save video directly to iphone photos',
      'iphone video downloader safari',
      'apple shortcut video downloader',
      'download video to camera roll ios',
      'save x gif iphone photos',
    ],
    h1: 'Save Videos Straight to iPhone Photos',
    intro:
      'Built specifically to remove iOS friction: instead of burying files in Downloads or failing with unsupported codecs, Grabber prepares iOS-ready MP4s in your browser and hands them straight to iPhone Photos.',
    highlights: [
      'Direct Save to Photos via native iOS Share Sheet — no sketchy App Store clones',
      'Automatic on-device WebCodecs compatibility fix for VP9, AV1, and X GIFs',
      'Works like a native app via Safari Share → Add to Home Screen',
      'Supports 1-tap Apple Shortcuts via https://downloadanyvideo.click/?url=...',
    ],
    steps: [
      {
        title: 'Add Grabber to your Home Screen (optional)',
        detail: 'In Safari, tap Share → Add to Home Screen for full-screen 1-tap access.',
      },
      {
        title: 'Or build the 1-tap Share Sheet Shortcut',
        detail: 'Tap "iPhone Shortcut" in the bottom bar for the 2-step Apple Shortcuts recipe.',
      },
      {
        title: 'Tap Save to Photos',
        detail: 'When your video finishes, tap Save to Photos → Save Video and it lands straight in your Camera Roll.',
      },
    ],
    faqs: [
      {
        q: 'Do I need to install an App Store app?',
        a: 'No. Grabber runs 100% in Safari (or as a Home Screen web app) and uses iOS’s native Share Sheet to save directly to Photos.',
      },
      {
        q: 'Why does Grabber say "Device" encoding on some iPhone videos?',
        a: 'iPhone Photos rejects certain codecs (VP9/AV1) and X GIF containers. Grabber automatically converts only incompatible files privately on your iPhone’s hardware encoder.',
      },
      {
        q: 'Are my downloaded files kept on a server?',
        a: 'No. Temporary files auto-delete right after download, and X direct downloads never touch our disk at all.',
      },
    ],
  },

  'instagram-downloader': {
    slug: 'instagram-downloader',
    navLabel: 'Instagram',
    title: 'Instagram Reels, Video & Photo Carousel Downloader',
    description:
      'Download Instagram Reels, videos, single photos, and multi-slide carousels in HD. Pick specific slides from carousels and save straight to iPhone Photos or desktop.',
    keywords: [
      'instagram carousel downloader',
      'download instagram reels iphone',
      'save instagram photos to camera roll',
      'instagram multi photo downloader',
    ],
    h1: 'Instagram Reels & Photo Carousel Downloader',
    intro:
      'Grab public Instagram Reels, videos, and multi-photo carousels cleanly. For carousels, preview every slide, untick any you don’t need, and save the rest to iPhone Photos in one tap.',
    highlights: [
      'Full carousel support — select/deselect individual photos and videos before saving',
      '1-tap batch Save to Photos on iPhone or staggered file downloads on desktop',
      'Automatic on-device iOS compatibility conversion for carousel videos',
      'Optional 9:16 vertical padding built right into Settings',
    ],
    steps: [
      {
        title: 'Copy any public Instagram Reel or post link',
        detail: 'Tap the Share / paper-plane icon on Instagram and choose Copy Link.',
      },
      {
        title: 'Paste into Grabber',
        detail: 'Reels download as HD MP4s; photo posts and carousels open in the interactive slide picker.',
      },
      {
        title: 'Save to Photos or Files',
        detail: 'Tick the slides you want and tap Save to Photos.',
      },
    ],
    faqs: [
      {
        q: 'Can I download all photos from an Instagram carousel at once?',
        a: 'Yes. Grabber fetches every slide in the carousel (up to 20 items), lets you untick any you want to skip, and saves the rest together.',
      },
      {
        q: 'Can Grabber download from private Instagram accounts?',
        a: 'No. Grabber only works on public posts and never asks for your Instagram login or cookies.',
      },
    ],
  },

  'tiktok-downloader': {
    slug: 'tiktok-downloader',
    navLabel: 'TikTok',
    title: 'TikTok Video Downloader — Fast HD MP4 for iPhone & Desktop',
    description:
      'Download public TikTok videos in crisp HD MP4 directly to iPhone Photos or desktop. Fast browser-based downloads with ephemeral storage and on-device processing.',
    keywords: [
      'tiktok video downloader iphone',
      'save tiktok to iphone photos',
      'download tiktok mp4 hd',
      'clean tiktok downloader',
    ],
    h1: 'TikTok Video Downloader',
    intro:
      'Download public TikTok videos in HD MP4 directly to your iPhone Camera Roll or computer — fast, clean, and with zero forced app installs.',
    highlights: [
      'High-definition MP4 downloads ready for iPhone Photos, Android, Mac, and Windows',
      '1-tap Paste & Fetch or launch directly from iPhone Share Sheet via Apple Shortcuts',
      'Local Editor included for trimming/9:16 padding and burning .srt subtitles privately on-device',
      'Ephemeral storage — temporary files auto-delete right after delivery',
    ],
    steps: [
      {
        title: 'Copy the TikTok video link',
        detail: 'Tap Share → Copy Link on any public TikTok video.',
      },
      {
        title: 'Paste and Fetch',
        detail: 'Grabber pulls the best available HD MP4 automatically.',
      },
      {
        title: 'Save straight to Photos',
        detail: 'Tap Save to Photos on iPhone or Save file on desktop.',
      },
    ],
    faqs: [
      {
        q: 'Does Grabber work with TikTok short links (vm.tiktok.com / vt.tiktok.com)?',
        a: 'Yes. Paste any standard or short TikTok link and Grabber resolves it automatically.',
      },
      {
        q: 'Do I need to create an account?',
        a: 'No account or sign-up is required.',
      },
    ],
  },
}

export const SEO_PAGE_LIST: SeoLandingSpec[] = Object.values(SEO_PAGES)

export function buildLandingMetadata(spec: SeoLandingSpec): Metadata {
  const url = `${SITE_URL}/${spec.slug}`
  return {
    title: spec.title,
    description: spec.description,
    keywords: spec.keywords,
    alternates: { canonical: `/${spec.slug}` },
    openGraph: {
      type: 'website',
      siteName: SITE_NAME,
      url,
      title: `${spec.title} — ${SITE_NAME}`,
      description: spec.description,
      images: [
        {
          url: '/og-image.png',
          width: 1200,
          height: 630,
          alt: `${SITE_NAME} — ${spec.h1}`,
        },
      ],
    },
    twitter: {
      card: 'summary_large_image',
      title: `${spec.title} — ${SITE_NAME}`,
      description: spec.description,
      images: ['/og-image.png'],
    },
  }
}

export function buildHomeJsonLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: SITE_NAME,
    url: SITE_URL,
    applicationCategory: 'MultimediaApplication',
    operatingSystem: 'iOS, Android, Windows, macOS, Linux',
    browserRequirements: 'Requires JavaScript',
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
    },
    description:
      'Fast browser-based video and photo downloader for X (Twitter), Instagram, TikTok, and YouTube with direct iPhone Photos saving and 1-tap 9:16 X Tweet Card video rendering.',
    featureList: [
      'Direct Save to iPhone Photos via native iOS Share Sheet',
      '1-tap 9:16 X (Twitter) dark-mode Tweet Card video renderer with Grok translation',
      'Instagram Reels and multi-slide photo carousel downloader',
      'On-device WebCodecs video compatibility processing and 9:16 vertical padding',
    ],
  }
}

export function buildLandingFaqJsonLd(spec: SeoLandingSpec) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: spec.faqs.map((f) => ({
      '@type': 'Question',
      name: f.q,
      acceptedAnswer: {
        '@type': 'Answer',
        text: f.a,
      },
    })),
  }
}
