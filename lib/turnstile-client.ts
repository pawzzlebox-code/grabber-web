// Client-side Cloudflare Turnstile coordinator.
//
// When NEXT_PUBLIC_TURNSTILE_SITE_KEY is unset (local dev), ensureTurnstileSession()
// is a zero-cost no-op. When configured in production:
//   - Warm sessions (`isSessionFresh() === true`) do NOT mount or run Turnstile
//     on page load and send zero `/api/verify` requests.
//   - Cold sessions obtain a single-use token from TurnstileGate and pass it
//     inline via `x-turnstile-token` on the first API call (1 RTT instead of 2).
//   - Concurrent cold API calls wait on the first inline verification so the
//     single-use token is never sent twice; `observeTurnstileResponse(res)`
//     reads `x-grabber-verified: 1` whenever the server mints `Set-Cookie`
//     (even on 4xx/5xx responses) and unlocks any queued waiters.

type TokenRequester = () => Promise<string | null>

const SESSION_STORAGE_KEY = 'grabber-ts-until'

let siteKeyProvider: TokenRequester | null = null
let providerWaiters: Array<(fn: TokenRequester | null) => void> = []
let sessionValidUntil = 0
let inFlightVerify: Promise<boolean> | null = null
let lastExchangedToken = ''

// Gate ensuring only one cold request consumes an inline single-use token at a
// time; concurrent callers wait for that request's response to mint the cookie.
let inlineGatePromise: Promise<void> | null = null
let releaseInlineGate: (() => void) | null = null
let inlineGateTimer: ReturnType<typeof setTimeout> | null = null

export const TURNSTILE_SITE_KEY = (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || '').trim()

export class TurnstileChallengeError extends Error {
  constructor(message = 'Bot verification timed out or was blocked by a browser extension. Please allow challenges.cloudflare.com and try again.') {
    super(message)
    this.name = 'TurnstileChallengeError'
  }
}

function readStoredValidUntil(): number {
  if (typeof window === 'undefined') return 0
  try {
    const raw = window.localStorage.getItem(SESSION_STORAGE_KEY)
    const n = raw ? parseInt(raw, 10) : 0
    return Number.isFinite(n) ? n : 0
  } catch {
    return 0
  }
}

function writeStoredValidUntil(ts: number) {
  if (typeof window === 'undefined') return
  try {
    if (ts > 0) window.localStorage.setItem(SESSION_STORAGE_KEY, String(ts))
    else window.localStorage.removeItem(SESSION_STORAGE_KEY)
  } catch {}
}

export function isSessionFresh(): boolean {
  const now = Date.now()
  if (now < sessionValidUntil) return true
  const stored = readStoredValidUntil()
  if (now < stored) {
    sessionValidUntil = stored
    return true
  }
  return false
}

export function registerTurnstileRequester(fn: TokenRequester | null) {
  siteKeyProvider = fn
  if (fn && providerWaiters.length > 0) {
    const waiters = providerWaiters.splice(0)
    for (const w of waiters) w(fn)
  }
}

async function waitForProvider(timeoutMs = 2000): Promise<TokenRequester | null> {
  if (siteKeyProvider) return siteKeyProvider
  return new Promise<TokenRequester | null>((resolve) => {
    const timer = setTimeout(() => {
      const idx = providerWaiters.indexOf(onReady)
      if (idx !== -1) providerWaiters.splice(idx, 1)
      resolve(siteKeyProvider)
    }, timeoutMs)
    const onReady = (fn: TokenRequester | null) => {
      clearTimeout(timer)
      resolve(fn)
    }
    providerWaiters.push(onReady)
  })
}

function settleInlineGate() {
  if (inlineGateTimer) {
    clearTimeout(inlineGateTimer)
    inlineGateTimer = null
  }
  const release = releaseInlineGate
  releaseInlineGate = null
  inlineGatePromise = null
  release?.()
}

export function markTurnstileVerified(ttlMs = 25 * 60 * 1000) {
  sessionValidUntil = Date.now() + ttlMs
  writeStoredValidUntil(sessionValidUntil)
  settleInlineGate()
}

/**
 * Inspect an API response for `x-grabber-verified: 1` (emitted whenever the
 * server verifies an inline `x-turnstile-token` and attaches `Set-Cookie`,
 * including on 4xx/5xx error responses) and release any concurrent waiters.
 */
export function observeTurnstileResponse(res: Pick<Response, 'headers'> | null | undefined) {
  if (res?.headers?.get('x-grabber-verified') === '1') {
    markTurnstileVerified()
  } else {
    settleInlineGate()
  }
}

/** Release the inline cold gate if a fetch threw a network error before headers arrived. */
export function releaseTurnstileAttempt() {
  settleInlineGate()
}

export function resetTurnstileSession() {
  sessionValidUntil = 0
  lastExchangedToken = ''
  writeStoredValidUntil(0)
  settleInlineGate()
}

/**
 * Explicit token-to-cookie exchange endpoint helper (kept for manual fallback).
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
 * Ensures the caller either has a fresh verified session cookie (returns `null`)
 * or obtains a single-use `x-turnstile-token` to pass inline on the API call.
 * Throws `TurnstileChallengeError` if Turnstile fails/times out instead of
 * letting unauthenticated requests burn rate-limit quota on doomed 403s.
 */
export async function ensureTurnstileSession(): Promise<string | null> {
  if (!TURNSTILE_SITE_KEY) return null
  if (isSessionFresh()) return null

  // Wait if another request is currently exchanging or inline-verifying a cold token
  while (inlineGatePromise || inFlightVerify) {
    if (inlineGatePromise) await inlineGatePromise
    if (inFlightVerify) await inFlightVerify
    if (isSessionFresh()) return null
  }

  const provider = await waitForProvider()
  if (!provider) {
    throw new TurnstileChallengeError()
  }

  // Acquire the cold inline gate BEFORE requesting the single-use token so
  // concurrent callers queue cleanly behind this request.
  let gateResolver: (() => void) | null = null
  inlineGatePromise = new Promise<void>((resolve) => {
    gateResolver = resolve
  })
  releaseInlineGate = gateResolver
  inlineGateTimer = setTimeout(settleInlineGate, 65_000)

  const token = await provider()
  if (!token) {
    settleInlineGate()
    throw new TurnstileChallengeError()
  }

  return token
}
