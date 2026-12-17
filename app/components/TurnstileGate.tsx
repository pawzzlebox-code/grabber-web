'use client'

import { useEffect, useRef } from 'react'
import {
  TURNSTILE_SITE_KEY,
  isSessionFresh,
  registerTurnstileRequester,
} from '@/lib/turnstile-client'

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: Record<string, unknown>) => string
      execute: (widgetId: string) => void
      reset: (widgetId: string) => void
      remove: (widgetId: string) => void
    }
  }
}

const SCRIPT_ID = 'cf-turnstile-script'
const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
const STALE_WIDGET_MS = 15_000
const RESUME_RESET_MS = 60_000
const SCRIPT_POLL_MS = 4_000
const REQUEST_TIMEOUT_MS = 18_000

/**
 * Cloudflare Turnstile widget mounted once at app root.
 *
 * - Skips mounting/executing completely on page load when `isSessionFresh()` is
 *   true (eliminates redundant PoW + `/api/verify` spam on tab reloads).
 * - On a cold session (or lazy 403 recovery), renders `appearance: 'interaction-only'`
 *   so the token is ready to attach inline via `x-turnstile-token` on the first API call.
 * - Resilient to iOS standalone PWA suspension: cleanly removes & remounts stale
 *   or WebKit-evicted iframes, replaces failed `<script>` tags, and auto-retries
 *   once on transient Turnstile errors before surfacing a failure.
 */
export default function TurnstileGate() {
  const containerRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | null>(null)
  const mountedAtRef = useRef(0)
  const pendingRef = useRef<Array<(token: string | null) => void>>([])
  const latestTokenRef = useRef<string | null>(null)
  const needsResetRef = useRef(false)
  const mountingOnLoadRef = useRef(false)
  const errorRetriesRef = useRef(0)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hiddenAtRef = useRef(0)

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return

    let disposed = false

    const clearRetryTimer = () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
    }

    const resolveAll = (token: string | null) => {
      const waiters = pendingRef.current.splice(0)
      for (const fn of waiters) fn(token)
    }

    const destroyWidget = () => {
      clearRetryTimer()
      if (widgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current)
        } catch {}
      }
      widgetIdRef.current = null
      mountedAtRef.current = 0
      latestTokenRef.current = null
      needsResetRef.current = false
      if (containerRef.current) {
        containerRef.current.innerHTML = ''
      }
    }

    const mountWidget = () => {
      if (disposed || !containerRef.current || !window.turnstile || widgetIdRef.current) return
      try {
        mountedAtRef.current = Date.now()
        needsResetRef.current = false
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: TURNSTILE_SITE_KEY,
          appearance: 'interaction-only',
          execution: 'render',
          theme: 'dark',
          callback: (token: string) => {
            errorRetriesRef.current = 0
            if (pendingRef.current.length > 0) {
              // Hand directly to waiting caller(s); mark consumed so next request remounts.
              latestTokenRef.current = null
              needsResetRef.current = true
              resolveAll(token)
            } else {
              // Stash fresh pre-solved cold token for the user's first API call.
              latestTokenRef.current = token
              needsResetRef.current = false
            }
          },
          'error-callback': (code?: unknown) => {
            if (typeof console !== 'undefined') {
              console.warn('[turnstile] widget error:', code)
            }
            latestTokenRef.current = null
            needsResetRef.current = true
            // Auto-retry once with a clean remount if callers are actively waiting
            // (recovers from transient iOS PWA wake / Cloudflare 110600/300010 glitches).
            if (!disposed && pendingRef.current.length > 0 && errorRetriesRef.current < 1) {
              errorRetriesRef.current += 1
              destroyWidget()
              retryTimerRef.current = setTimeout(() => {
                retryTimerRef.current = null
                if (!disposed && pendingRef.current.length > 0) {
                  ensureScriptAndMount()
                }
              }, 350)
              return
            }
            errorRetriesRef.current = 0
            resolveAll(null)
          },
          'expired-callback': () => {
            latestTokenRef.current = null
            needsResetRef.current = true
          },
          'timeout-callback': () => {
            latestTokenRef.current = null
            needsResetRef.current = true
            resolveAll(null)
          },
        })
      } catch (err) {
        if (typeof console !== 'undefined') {
          console.warn('[turnstile] render failed:', err)
        }
        widgetIdRef.current = null
        mountedAtRef.current = 0
        needsResetRef.current = true
        resolveAll(null)
      }
    }

    const injectFreshScript = () => {
      if (disposed) return
      const stale = document.getElementById(SCRIPT_ID)
      if (stale) stale.remove()

      const s = document.createElement('script')
      s.id = SCRIPT_ID
      s.src = SCRIPT_SRC
      s.async = true
      s.defer = true
      s.onload = () => {
        mountingOnLoadRef.current = false
        mountWidget()
      }
      s.onerror = () => {
        mountingOnLoadRef.current = false
        s.dataset.tsFailed = '1'
        s.remove()
        needsResetRef.current = true
        resolveAll(null)
      }
      document.head.appendChild(s)
    }

    const ensureScriptAndMount = () => {
      if (disposed) return
      if (window.turnstile) {
        mountWidget()
        return
      }
      const existing = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null
      if (existing) {
        // If an earlier script tag already failed, replace it immediately.
        if (existing.dataset.tsFailed === '1') {
          injectFreshScript()
          return
        }
        if (!mountingOnLoadRef.current) {
          mountingOnLoadRef.current = true
          let pollStopped = false
          const pollStart = Date.now()
          const checkReady = () => {
            if (disposed || pollStopped) return
            if (window.turnstile) {
              pollStopped = true
              mountingOnLoadRef.current = false
              mountWidget()
            } else if (Date.now() - pollStart < SCRIPT_POLL_MS) {
              setTimeout(checkReady, 50)
            } else {
              // Existing <script> likely failed before our listener attached (e.g., iOS PWA wake);
              // remove the dead tag and inject a fresh one once.
              pollStopped = true
              mountingOnLoadRef.current = false
              injectFreshScript()
            }
          }
          existing.addEventListener('load', () => {
            if (pollStopped) return
            pollStopped = true
            mountingOnLoadRef.current = false
            mountWidget()
          }, { once: true })
          existing.addEventListener('error', () => {
            if (pollStopped) return
            pollStopped = true
            mountingOnLoadRef.current = false
            existing.dataset.tsFailed = '1'
            injectFreshScript()
          }, { once: true })
          checkReady()
        }
        return
      }
      injectFreshScript()
    }

    const remountWidget = () => {
      destroyWidget()
      ensureScriptAndMount()
    }

    registerTurnstileRequester(() => {
      if (latestTokenRef.current && !needsResetRef.current) {
        const tok = latestTokenRef.current
        latestTokenRef.current = null
        needsResetRef.current = true
        return Promise.resolve(tok)
      }

      errorRetriesRef.current = 0

      return new Promise<string | null>((resolve) => {
        const timeout = setTimeout(() => {
          const idx = pendingRef.current.indexOf(onToken)
          if (idx !== -1) pendingRef.current.splice(idx, 1)
          needsResetRef.current = true
          resolve(null)
        }, REQUEST_TIMEOUT_MS)

        const onToken = (tok: string | null) => {
          clearTimeout(timeout)
          resolve(tok)
        }

        pendingRef.current.push(onToken)

        const widgetAgeMs = mountedAtRef.current > 0 ? Date.now() - mountedAtRef.current : Infinity
        if (!widgetIdRef.current) {
          ensureScriptAndMount()
        } else if (needsResetRef.current || widgetAgeMs > STALE_WIDGET_MS) {
          // Clean remove + re-render instead of turnstile.reset(): guarantees recovery
          // when iOS WebKit suspends/evicts the Turnstile iframe in a backgrounded PWA.
          remountWidget()
        }
      })
    })

    // Recover automatically when an iOS standalone PWA or mobile tab resumes from
    // background suspension or bfcache restore.
    const onVisibilityChange = () => {
      if (disposed) return
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now()
        return
      }
      const hiddenFor = hiddenAtRef.current > 0 ? Date.now() - hiddenAtRef.current : 0
      hiddenAtRef.current = 0
      if (hiddenFor >= RESUME_RESET_MS && pendingRef.current.length === 0) {
        destroyWidget()
        if (!isSessionFresh()) {
          ensureScriptAndMount()
        }
      }
    }

    const onPageShow = (e: PageTransitionEvent) => {
      if (disposed || !e.persisted) return
      if (pendingRef.current.length === 0) {
        destroyWidget()
        if (!isSessionFresh()) {
          ensureScriptAndMount()
        }
      }
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pageshow', onPageShow)

    // Only pre-solve Turnstile on page load when the session is COLD.
    // Warm sessions skip widget execution completely until expiry / 403.
    if (!isSessionFresh()) {
      ensureScriptAndMount()
    }

    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pageshow', onPageShow)
      registerTurnstileRequester(null)
      resolveAll(null)
      destroyWidget()
    }
  }, [])

  if (!TURNSTILE_SITE_KEY) return null
  return <div ref={containerRef} className="flex justify-center empty:hidden" />
}
