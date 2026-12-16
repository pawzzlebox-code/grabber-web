import SeoLandingPage from '../components/SeoLandingPage'
import { buildLandingMetadata, SEO_PAGES } from '@/lib/seo-pages'

const spec = SEO_PAGES['iphone-video-downloader']
export const metadata = buildLandingMetadata(spec)

export default function IphoneVideoDownloaderPage() {
  return <SeoLandingPage spec={spec} />
}
