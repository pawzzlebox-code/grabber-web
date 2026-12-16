import type { Metadata, Viewport } from 'next'
import Script from 'next/script'
import './globals.css'

const TURNSTILE_SITE_KEY = (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || '').trim()

export const metadata: Metadata = {
  title: 'Grabber — Fast Video & Photo Downloader',
  description: 'Download videos, audio, and photo carousels from YouTube, Instagram, X, TikTok, and 1800+ sites. Processed privately in your browser.',
  manifest: '/manifest.json',
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  themeColor: '#5d6880',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://challenges.cloudflare.com" />
        <link rel="preconnect" href="https://video.twimg.com" crossOrigin="anonymous" />
      </head>
      <body className="min-h-screen">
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
