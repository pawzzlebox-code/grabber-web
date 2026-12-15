// Client-side Cloudflare Turnstile coordinator.
//
// When NEXT_PUBLIC_TURNSTILE_SITE_KEY is unset (local dev), ensureTurnstileSession()
// is a zero-cost no-op. When configured in production, TurnstileGate registers
// a token provider that exchanges a Turnstile challenge token at POST /api/verify
// for a 30-minute HttpOnly session cookie (so users aren't re-challenged on every tap).

type TokenRequester = () => Promise<string | null>

let siteKeyProvider: TokenRequester | null = null
let sessionValidUntil = 0
let inFlightVerify: Promise<boolean> | null = null

export const TURNSTILE_SITE_KEY = (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || '').trim()

export function registerTurnstileRequester(fn: TokenRequester | null) {
  siteKeyProvider = fn
}

export function markTurnstileVerified(ttlMs = 25 * 60 * 1000) {
  sessionValidUntil = Date.now() + ttlMs
}

export function resetTurnstileSession() {
  sessionValidUntil = 0
}

/**
 * Ensures the browser holds a fresh verified session cookie before hitting a
 * Turnstile-protected API route. Returns any freshly minted token so callers
 * can also pass `x-turnstile-token` as a header fallback if needed.
 */
export async function ensureTurnstileSession(): Promise<string | null> {
  if (!TURNSTILE_SITE_KEY) return null
  if (Date.now() < sessionValidUntil) return null

  if (!siteKeyProvider) return null

  if (inFlightVerify) {
    await inFlightVerify
    return null
  }

  let latestToken: string | null = null
  inFlightVerify = (async () => {
    const token = await siteKeyProvider?.()
    if (!token) return false
    latestToken = token
    try {
      const res = await fetch('/api/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
        credentials: 'same-origin',
      })
      if (res.ok) {
        markTurnstileVerified()
        return true
      }
    } catch {}
    return false
  })()

  try {
    await inFlightVerify
  } finally {
    inFlightVerify = null
  }
  return latestToken
}
