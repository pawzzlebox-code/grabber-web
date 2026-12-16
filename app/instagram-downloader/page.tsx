import SeoLandingPage from '../components/SeoLandingPage'
import { buildLandingMetadata, SEO_PAGES } from '@/lib/seo-pages'

const spec = SEO_PAGES['instagram-downloader']
export const metadata = buildLandingMetadata(spec)

export default function InstagramDownloaderPage() {
  return <SeoLandingPage spec={spec} />
}
