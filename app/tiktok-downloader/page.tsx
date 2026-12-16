import SeoLandingPage from '../components/SeoLandingPage'
import { buildLandingMetadata, SEO_PAGES } from '@/lib/seo-pages'

const spec = SEO_PAGES['tiktok-downloader']
export const metadata = buildLandingMetadata(spec)

export default function TiktokDownloaderPage() {
  return <SeoLandingPage spec={spec} />
}
