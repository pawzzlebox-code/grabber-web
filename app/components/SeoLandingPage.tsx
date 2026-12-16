import Link from 'next/link'
import GrabberApp from './GrabberApp'
import {
  buildHomeJsonLd,
  buildLandingFaqJsonLd,
  SEO_PAGE_LIST,
  type SeoLandingSpec,
} from '@/lib/seo-pages'

export default function SeoLandingPage({ spec }: { spec: SeoLandingSpec }) {
  const appJsonLd = buildHomeJsonLd()
  const faqJsonLd = buildLandingFaqJsonLd(spec)
  const siblings = SEO_PAGE_LIST.filter((p) => p.slug !== spec.slug)

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(appJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd) }}
      />

      <GrabberApp />

      <section className="w-full max-w-lg mx-auto px-3 sm:px-4 pb-10 pt-3">
        <article className="panel p-4 sm:p-5 space-y-5 text-xs text-text-primary leading-relaxed">
          <header className="space-y-1.5 border-b border-subtle/30 pb-3.5">
            <h1 className="pixel-head text-sm sm:text-base font-bold uppercase tracking-[0.14em]">
              {spec.h1}
            </h1>
            <p className="text-text-secondary">{spec.intro}</p>
          </header>

          <div className="space-y-2">
            <h2 className="text-[11px] font-bold uppercase tracking-[0.14em] text-text-primary">
              Why Grabber
            </h2>
            <ul className="space-y-1.5 text-text-secondary list-disc list-inside">
              {spec.highlights.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>

          <div className="space-y-2">
            <h2 className="text-[11px] font-bold uppercase tracking-[0.14em] text-text-primary">
              How It Works
            </h2>
            <ol className="space-y-2">
              {spec.steps.map((step, i) => (
                <li key={step.title} className="inset-field p-2.5 text-[#dfe5f0]">
                  <p className="font-bold text-white">
                    {i + 1}. {step.title}
                  </p>
                  <p className="text-[11px] text-[#b9c5db] mt-0.5">{step.detail}</p>
                </li>
              ))}
            </ol>
          </div>

          <div className="space-y-2.5">
            <h2 className="text-[11px] font-bold uppercase tracking-[0.14em] text-text-primary">
              FAQ
            </h2>
            <div className="space-y-2.5">
              {spec.faqs.map((faq) => (
                <div key={faq.q} className="border-t border-subtle/25 pt-2.5 first:border-t-0 first:pt-0">
                  <h3 className="font-bold text-text-primary">{faq.q}</h3>
                  <p className="text-text-secondary mt-0.5">{faq.a}</p>
                </div>
              ))}
            </div>
          </div>

          <nav
            aria-label="More Grabber tools"
            className="border-t border-subtle/30 pt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[10px] font-bold uppercase tracking-wider"
          >
            <Link href="/" className="text-accent hover:underline">
              Home
            </Link>
            {siblings.map((p) => (
              <Link key={p.slug} href={`/${p.slug}`} className="text-text-secondary hover:text-accent">
                {p.navLabel}
              </Link>
            ))}
          </nav>
        </article>
      </section>
    </>
  )
}
