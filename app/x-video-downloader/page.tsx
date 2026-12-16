import SeoLandingPage from '../components/SeoLandingPage'
import { buildLandingMetadata, SEO_PAGES } from '@/lib/seo-pages'

const spec = SEO_PAGES['x-video-downloader']
export const metadata = buildLandingMetadata(spec)

export default function XVideoDownloaderPage() {
  return <SeoLandingPage spec={spec} />
}
