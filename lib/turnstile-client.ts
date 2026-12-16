// Client-side Cloudflare Turnstile coordinator.
//
// When NEXT_PUBLIC_TURNSTILE_SITE_KEY is unset (local dev), ensureTurnstileSession()
// is a zero-cost no-op. When configured in production, TurnstileGate runs
// Turnstile automatically on page load and exchanges the single-use token ONCE
// via POST /api/verify for a 30-minute HttpOnly session cookie.

type TokenRequester = () => Promise<string | null>

let siteKeyProvider: TokenRequester | null = null
let sessionValidUntil = 0
let inFlightVerify: Promise<boolean> | null = null
let lastExchangedToken = ''

export const TURNSTILE_SITE_KEY = (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || '').trim()

export function registerTurnstileRequester(fn: TokenRequester | null) {
  siteKeyProvider = fn
}

export function markTurnstileVerified(ttlMs = 25 * 60 * 1000) {
  sessionValidUntil = Date.now() + ttlMs
}

export function resetTurnstileSession() {
  sessionValidUntil = 0
  lastExchangedToken = ''
}

/**
 * Exchanges a single-use Turnstile challenge token ONCE for the 30-minute
 * HttpOnly session cookie. Deduplicates concurrent exchanges of the same token.
 */
export function exchangeTurnstileToken(token: string): Promise<boolean> {
  const trimmed = (token || '').trim()
  if (!trimmed) return Promise.resolve(false)
  if (Date.now() < sessionValidUntil && trimmed === lastExchangedToken) {
    return Promise.resolve(true)
  }
  if (inFlightVerify && trimmed === lastExchangedToken) {
    return inFlightVerify
  }

  lastExchangedToken = trimmed
  const p = (async () => {
    try {
      const res = await fetch('/api/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: trimmed }),
        credentials: 'same-origin',
      })
      if (res.ok) {
        markTurnstileVerified()
        return true
      }
    } catch {}
    return false
  })()

  inFlightVerify = p
  p.finally(() => {
    if (inFlightVerify === p) inFlightVerify = null
  })
  return p
}

/**
 * Ensures the browser holds a fresh verified session cookie before hitting a
 * Turnstile-protected API route. Waits cleanly for any in-flight verification
 * or Turnstile script load instead of racing ahead with no cookie.
 */
export async function ensureTurnstileSession(): Promise<string | null> {
  if (!TURNSTILE_SITE_KEY) return null
  if (Date.now() < sessionValidUntil) return null

  if (inFlightVerify) {
    const ok = await inFlightVerify
    if (ok) return null
  }

  if (!siteKeyProvider) return null

  const token = await siteKeyProvider()
  if (!token) return null

  const ok = await exchangeTurnstileToken(token)
  // Once POST /api/verify succeeded, the HttpOnly cookie is set; do NOT resend
  // the already-consumed single-use token in x-turnstile-token.
  return ok ? null : token
}
