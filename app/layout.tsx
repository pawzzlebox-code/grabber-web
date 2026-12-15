import type { Metadata, Viewport } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: 'Grabber — Free, Ad-Free Video & Photo Downloader',
  description: 'Download videos, audio, and photo carousels from YouTube, Instagram, X, TikTok, and 1800+ sites. No ads, no accounts, processed privately in your browser.',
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
      <body className="min-h-screen">{children}</body>
    </html>
  )
}
