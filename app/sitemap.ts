import type { MetadataRoute } from 'next'
import { SEO_PAGE_LIST, SITE_URL } from '@/lib/seo-pages'

export default function sitemap(): MetadataRoute.Sitemap {
  const now = new Date()
  return [
    {
      url: `${SITE_URL}/`,
      lastModified: now,
      changeFrequency: 'weekly',
      priority: 1.0,
    },
    ...SEO_PAGE_LIST.map((p) => ({
      url: `${SITE_URL}/${p.slug}`,
      lastModified: now,
      changeFrequency: 'weekly' as const,
      priority: p.slug === 'tweet-card' || p.slug === 'x-video-downloader' ? 0.9 : 0.85,
    })),
  ]
}
