// Silent standalone-PWA build freshness detection.
//
// iOS Home Screen PWAs (`display: standalone`) keep their WebView process alive
// indefinitely with no reload button. When the user returns to an idle standalone
// PWA after a new deploy, we compare the already-loaded Next.js page/main chunk
// filename against the latest homepage HTML and reload cleanly — without adding
// any public version endpoint or leaking build metadata.

const PAGE_CHUNK_RE = /\/_next\/static\/chunks\/app\/page-[a-f0-9]+\.js/i
const MAIN_CHUNK_RE = /\/_next\/static\/chunks\/main-app-[a-f0-9]+\.js/i

export function extractBuildChunkFromHtml(html: string): string | null {
  if (!html) return null
  const pageMatch = html.match(PAGE_CHUNK_RE)
  if (pageMatch) return pageMatch[0]
  const mainMatch = html.match(MAIN_CHUNK_RE)
  if (mainMatch) return mainMatch[0]
  return null
}

export function extractLoadedBuildChunk(scripts: Iterable<{ src?: string }>): string | null {
  let fallbackMain: string | null = null
  for (const s of scripts) {
    const src = s?.src || ''
    if (!src) continue
    const pageMatch = src.match(PAGE_CHUNK_RE)
    if (pageMatch) return pageMatch[0]
    if (!fallbackMain) {
      const mainMatch = src.match(MAIN_CHUNK_RE)
      if (mainMatch) fallbackMain = mainMatch[0]
    }
  }
  return fallbackMain
}

export function hasNewerStandaloneBuild(currentChunk: string | null, freshHtml: string): boolean {
  if (!currentChunk) return false
  const latestChunk = extractBuildChunkFromHtml(freshHtml)
  if (!latestChunk) return false
  // Only compare same-kind chunks (page vs page, or main-app vs main-app) so a
  // missing match never triggers a false reload loop.
  const currentIsPage = PAGE_CHUNK_RE.test(currentChunk)
  const latestIsPage = PAGE_CHUNK_RE.test(latestChunk)
  if (currentIsPage !== latestIsPage) return false
  return currentChunk !== latestChunk
}
