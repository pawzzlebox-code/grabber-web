import Link from 'next/link'
import GrabberApp from './components/GrabberApp'
import { buildHomeJsonLd, SEO_PAGE_LIST } from '@/lib/seo-pages'

export default function Home() {
  const jsonLd = buildHomeJsonLd()
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <GrabberApp />
      <nav
        aria-label="Tools"
        className="hidden sm:flex w-full max-w-lg mx-auto px-4 pb-5 pt-1 flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[10px] uppercase tracking-wider text-[#6f7b91]"
      >
        {SEO_PAGE_LIST.map((p) => (
          <Link
            key={p.slug}
            href={`/${p.slug}`}
            className="hover:text-[#b9c5db] transition-colors"
          >
            {p.navLabel}
          </Link>
        ))}
      </nav>
    </>
  )
}
