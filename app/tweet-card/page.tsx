import SeoLandingPage from '../components/SeoLandingPage'
import { buildLandingMetadata, SEO_PAGES } from '@/lib/seo-pages'

const spec = SEO_PAGES['tweet-card']
export const metadata = buildLandingMetadata(spec)

export default function TweetCardPage() {
  return <SeoLandingPage spec={spec} />
}
