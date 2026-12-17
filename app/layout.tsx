import type { Metadata, Viewport } from 'next'
import Script from 'next/script'
import { SITE_NAME, SITE_URL } from '@/lib/seo-pages'
import './globals.css'

const TURNSTILE_SITE_KEY = (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || '').trim()

const DEFAULT_TITLE = 'Grabber — Video Downloader & 9:16 X Tweet Card Maker'
const DEFAULT_DESCRIPTION =
  'Save videos, GIFs, and photo carousels from X (Twitter), Instagram, TikTok, and YouTube straight to iPhone Photos or desktop. Includes 1-tap 9:16 dark-mode X Tweet Card rendering on-device.'

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: DEFAULT_TITLE,
    template: `%s — ${SITE_NAME}`,
  },
  description: DEFAULT_DESCRIPTION,
  keywords: [
    'video downloader',
    'x video downloader',
    'twitter video downloader iphone',
    'tweet card video maker',
    'save video to iphone photos',
    'instagram carousel downloader',
    'tiktok video downloader',
  ],
  alternates: {
    canonical: '/',
  },
  robots: {
    index: true,
    follow: true,
  },
  openGraph: {
    type: 'website',
    siteName: SITE_NAME,
    url: SITE_URL,
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    images: [
      {
        url: '/og-image.png',
        width: 1200,
        height: 630,
        alt: 'Grabber — Fast Video & Photo Downloader + 9:16 X Tweet Cards',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    images: ['/og-image.png'],
  },
  manifest: '/manifest.json',
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#5d6880',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://challenges.cloudflare.com" />
        <link rel="preconnect" href="https://video.twimg.com" crossOrigin="anonymous" />
      </head>
      <body className="min-h-[100dvh]">
        {TURNSTILE_SITE_KEY && (
          <Script
            id="cf-turnstile-script"
            src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
            strategy="afterInteractive"
          />
        )}
        {children}
      </body>
    </html>
  )
}
