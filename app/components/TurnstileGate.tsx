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

/**
 * Cloudflare Turnstile widget mounted once at app root.
 *
 * - Skips mounting/executing completely on page load when `isSessionFresh()` is
 *   true (eliminates redundant PoW + `/api/verify` spam on tab reloads).
 * - On a cold session (or lazy 403 recovery), renders `appearance: 'interaction-only'`
 *   so the token is ready to attach inline via `x-turnstile-token` on the first API call.
 */
export default function TurnstileGate() {
  const containerRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | null>(null)
  const pendingRef = useRef<Array<(token: string | null) => void>>([])
  const latestTokenRef = useRef<string | null>(null)
  const needsResetRef = useRef(false)
  const mountingOnLoadRef = useRef(false)

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return

    let disposed = false

    const resolveAll = (token: string | null) => {
      const waiters = pendingRef.current.splice(0)
      for (const fn of waiters) fn(token)
    }

    const mountWidget = () => {
      if (disposed || !containerRef.current || !window.turnstile || widgetIdRef.current) return
      try {
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: TURNSTILE_SITE_KEY,
          appearance: 'interaction-only',
          execution: 'render',
          theme: 'dark',
          callback: (token: string) => {
            if (pendingRef.current.length > 0) {
              // Hand directly to waiting caller(s); mark consumed so next request resets.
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
        resolveAll(null)
      }
    }

    const ensureScriptAndMount = () => {
      if (disposed) return
      if (window.turnstile) {
        mountWidget()
        return
      }
      const existing = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null
      if (existing) {
        if (!mountingOnLoadRef.current) {
          mountingOnLoadRef.current = true
          const pollStart = Date.now()
          const checkReady = () => {
            if (disposed) return
            if (window.turnstile) {
              mountingOnLoadRef.current = false
              mountWidget()
            } else if (Date.now() - pollStart < 10_000) {
              setTimeout(checkReady, 50)
            } else {
              mountingOnLoadRef.current = false
              needsResetRef.current = true
              resolveAll(null)
            }
          }
          existing.addEventListener('load', () => {
            mountingOnLoadRef.current = false
            mountWidget()
          }, { once: true })
          existing.addEventListener('error', () => {
            mountingOnLoadRef.current = false
            needsResetRef.current = true
            resolveAll(null)
          }, { once: true })
          checkReady()
        }
        return
      }
      const s = document.createElement('script')
      s.id = SCRIPT_ID
      s.src = SCRIPT_SRC
      s.async = true
      s.defer = true
      s.onload = mountWidget
      s.onerror = () => {
        needsResetRef.current = true
        resolveAll(null)
      }
      document.head.appendChild(s)
    }

    registerTurnstileRequester(() => {
      if (latestTokenRef.current && !needsResetRef.current) {
        const tok = latestTokenRef.current
        latestTokenRef.current = null
        needsResetRef.current = true
        return Promise.resolve(tok)
      }

      return new Promise<string | null>((resolve) => {
        const timeout = setTimeout(() => {
          const idx = pendingRef.current.indexOf(onToken)
          if (idx !== -1) pendingRef.current.splice(idx, 1)
          needsResetRef.current = true
          resolve(null)
        }, 12_000)

        const onToken = (tok: string | null) => {
          clearTimeout(timeout)
          resolve(tok)
        }

        pendingRef.current.push(onToken)

        if (widgetIdRef.current && window.turnstile && needsResetRef.current) {
          needsResetRef.current = false
          try {
            window.turnstile.reset(widgetIdRef.current)
          } catch {
            const idx = pendingRef.current.indexOf(onToken)
            if (idx !== -1) pendingRef.current.splice(idx, 1)
            clearTimeout(timeout)
            resolve(null)
          }
        } else if (!widgetIdRef.current) {
          ensureScriptAndMount()
        }
      })
    })

    // Only pre-solve Turnstile on page load when the session is COLD.
    // Warm sessions skip widget execution completely until expiry / 403.
    if (!isSessionFresh()) {
      ensureScriptAndMount()
    }

    return () => {
      disposed = true
      registerTurnstileRequester(null)
      resolveAll(null)
      if (widgetIdRef.current && window.turnstile) {
        try { window.turnstile.remove(widgetIdRef.current) } catch {}
        widgetIdRef.current = null
      }
    }
  }, [])

  if (!TURNSTILE_SITE_KEY) return null
  return <div ref={containerRef} className="flex justify-center empty:hidden" />
}
