'use client'

import { useEffect, useRef, useState } from 'react'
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
const INTERACTIVE_TIMEOUT_MS = 60_000
const STANDALONE_VISIBLE_FALLBACK_MS = 4_500

function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false
  return (
    Boolean((navigator as unknown as { standalone?: boolean }).standalone) ||
    Boolean(window.matchMedia?.('(display-mode: standalone)').matches)
  )
}

/**
 * Cloudflare Turnstile widget mounted once at app root.
 *
 * - Skips mounting/executing completely on page load when `isSessionFresh()` is
 *   true (eliminates redundant PoW + `/api/verify` spam on tab reloads).
 * - On a cold session (or lazy 403 recovery), starts in `interaction-only` mode
 *   so the token is ready to attach inline via `x-turnstile-token` on the first API call.
 * - Resilient to iOS standalone PWA (`WebApp.app`) sandboxing:
 *   - Cleanly removes & remounts stale/WebKit-evicted iframes and dead `<script>` tags.
 *   - Automatically promotes to visible `appearance: 'always'` if the silent iframe
 *     stalls (>4.5s in standalone PWA) or errors, preventing WebKit from throttling
 *     0x0 cross-origin iframes and letting users complete interactive checks cleanly.
 *   - Extends the wait timeout to 60s when Cloudflare triggers `before-interactive-callback`
 *     and collapses the widget immediately once solved.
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
  const standaloneFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hiddenAtRef = useRef(0)
  const forceVisibleRef = useRef(false)
  const interactiveActiveRef = useRef(false)
  const extendPendingTimeoutsRef = useRef<(() => void) | null>(null)
  const [showPromptBanner, setShowPromptBanner] = useState(false)

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return

    let disposed = false

    const clearTimers = () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
      if (standaloneFallbackTimerRef.current) {
        clearTimeout(standaloneFallbackTimerRef.current)
        standaloneFallbackTimerRef.current = null
      }
    }

    const resolveAll = (token: string | null) => {
      const waiters = pendingRef.current.splice(0)
      for (const fn of waiters) fn(token)
    }

    const destroyWidget = () => {
      clearTimers()
      interactiveActiveRef.current = false
      if (!disposed) setShowPromptBanner(false)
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
      const standalone = isStandalonePwa()
      const useVisible = forceVisibleRef.current
      try {
        mountedAtRef.current = Date.now()
        needsResetRef.current = false
        if (useVisible && !disposed) {
          setShowPromptBanner(true)
          extendPendingTimeoutsRef.current?.()
        }
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: TURNSTILE_SITE_KEY,
          appearance: useVisible ? 'always' : 'interaction-only',
          execution: 'render',
          retry: 'auto',
          theme: 'dark',
          callback: (token: string) => {
            clearTimers()
            errorRetriesRef.current = 0
            forceVisibleRef.current = false
            interactiveActiveRef.current = false
            if (!disposed) setShowPromptBanner(false)
            if (pendingRef.current.length > 0) {
              // Hand directly to waiting caller(s); tear down visible widget cleanly
              // so it never lingers at the top once the 25-min session cookie is minted.
              latestTokenRef.current = null
              needsResetRef.current = true
              resolveAll(token)
              if (useVisible) {
                setTimeout(() => {
                  if (!disposed && pendingRef.current.length === 0) destroyWidget()
                }, 150)
              }
            } else {
              // Stash fresh pre-solved cold token for the user's first API call.
              latestTokenRef.current = token
              needsResetRef.current = false
            }
          },
          'before-interactive-callback': () => {
            interactiveActiveRef.current = true
            if (standaloneFallbackTimerRef.current) {
              clearTimeout(standaloneFallbackTimerRef.current)
              standaloneFallbackTimerRef.current = null
            }
            if (!disposed) setShowPromptBanner(true)
            extendPendingTimeoutsRef.current?.()
          },
          'after-interactive-callback': () => {
            interactiveActiveRef.current = false
          },
          'error-callback': (code?: unknown) => {
            if (typeof console !== 'undefined') {
              console.warn('[turnstile] widget error:', code)
            }
            latestTokenRef.current = null
            needsResetRef.current = true
            // Auto-retry once with a clean visible remount if callers are actively
            // waiting (recovers from iOS standalone PWA 0x0 iframe throttling and
            // transient Cloudflare 110600/300010/600010 glitches).
            if (!disposed && pendingRef.current.length > 0 && errorRetriesRef.current < 1) {
              errorRetriesRef.current += 1
              forceVisibleRef.current = true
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
            forceVisibleRef.current = false
            if (!disposed) setShowPromptBanner(false)
            resolveAll(null)
          },
          'expired-callback': () => {
            latestTokenRef.current = null
            needsResetRef.current = true
          },
          'timeout-callback': () => {
            latestTokenRef.current = null
            needsResetRef.current = true
            if (!disposed && pendingRef.current.length > 0 && !forceVisibleRef.current) {
              forceVisibleRef.current = true
              destroyWidget()
              ensureScriptAndMount()
              return
            }
            forceVisibleRef.current = false
            if (!disposed) setShowPromptBanner(false)
            resolveAll(null)
          },
        })

        // In iOS standalone Home Screen PWAs, WebKit frequently throttles 0x0
        // cross-origin iframes (interaction-only) when Apple PAT is unavailable.
        // If the invisible widget hasn't solved within 4.5s while a user is waiting,
        // promote cleanly to a visible widget so WebKit executes it at full speed.
        if (standalone && !useVisible && pendingRef.current.length > 0) {
          standaloneFallbackTimerRef.current = setTimeout(() => {
            standaloneFallbackTimerRef.current = null
            if (
              !disposed &&
              pendingRef.current.length > 0 &&
              !latestTokenRef.current &&
              !interactiveActiveRef.current &&
              !forceVisibleRef.current
            ) {
              forceVisibleRef.current = true
              destroyWidget()
              ensureScriptAndMount()
            }
          }, STANDALONE_VISIBLE_FALLBACK_MS)
        }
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
      const standalone = isStandalonePwa()

      return new Promise<string | null>((resolve) => {
        const handleTimeout = () => {
          const idx = pendingRef.current.indexOf(onToken)
          if (idx !== -1) pendingRef.current.splice(idx, 1)
          needsResetRef.current = true
          resolve(null)
          forceVisibleRef.current = false
          if (!disposed) setShowPromptBanner(false)
        }

        let timeout = setTimeout(handleTimeout, REQUEST_TIMEOUT_MS)

        const extendTimeout = () => {
          clearTimeout(timeout)
          timeout = setTimeout(handleTimeout, INTERACTIVE_TIMEOUT_MS)
        }
        extendPendingTimeoutsRef.current = extendTimeout

        const onToken = (tok: string | null) => {
          clearTimeout(timeout)
          if (extendPendingTimeoutsRef.current === extendTimeout) {
            extendPendingTimeoutsRef.current = null
          }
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
        } else if (standalone && !forceVisibleRef.current && !standaloneFallbackTimerRef.current) {
          // Widget was pre-mounted on load/resume before the tap — if it still
          // hasn't solved shortly after the tap in standalone PWA, promote visibly.
          standaloneFallbackTimerRef.current = setTimeout(() => {
            standaloneFallbackTimerRef.current = null
            if (
              !disposed &&
              pendingRef.current.length > 0 &&
              !latestTokenRef.current &&
              !interactiveActiveRef.current &&
              !forceVisibleRef.current
            ) {
              forceVisibleRef.current = true
              destroyWidget()
              ensureScriptAndMount()
            }
          }, STANDALONE_VISIBLE_FALLBACK_MS)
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
        forceVisibleRef.current = false
        destroyWidget()
        if (!isSessionFresh()) {
          ensureScriptAndMount()
        }
      }
    }

    const onPageShow = (e: PageTransitionEvent) => {
      if (disposed || !e.persisted) return
      if (pendingRef.current.length === 0) {
        forceVisibleRef.current = false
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
  return (
    <div className={showPromptBanner ? 'w-full px-3 pt-3' : undefined}>
      {showPromptBanner && (
        <p className="text-center text-[10px] font-bold uppercase tracking-[0.14em] text-[#dfe5f0] mb-1.5">
          Quick verification check
        </p>
      )}
      <div ref={containerRef} className="flex justify-center empty:hidden" />
    </div>
  )
}
