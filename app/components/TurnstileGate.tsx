'use client'

import { useEffect, useRef } from 'react'
import {
  TURNSTILE_SITE_KEY,
  exchangeTurnstileToken,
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

/**
 * Cloudflare Turnstile widget mounted once at app root.
 *
 * Uses `appearance: 'interaction-only'` in a real (non-`display: none`) DOM
 * container so iOS Safari always loads the challenge iframe, works with both
 * Invisible and Managed widgets, auto-verifies silently on page load, and
 * stays visually invisible unless Cloudflare explicitly requests interaction.
 */
export default function TurnstileGate() {
  const containerRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | null>(null)
  const pendingRef = useRef<Array<(token: string | null) => void>>([])
  const latestTokenRef = useRef<string | null>(null)
  const needsResetRef = useRef(false)
  const scriptReadyRef = useRef(false)

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return

    let disposed = false

    const resolveAll = (token: string | null) => {
      const waiters = pendingRef.current.splice(0)
      for (const fn of waiters) fn(token)
    }

    const mountWidget = () => {
      if (disposed || !containerRef.current || !window.turnstile || widgetIdRef.current) return
      scriptReadyRef.current = true
      try {
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: TURNSTILE_SITE_KEY,
          appearance: 'interaction-only',
          execution: 'render',
          theme: 'dark',
          callback: (token: string) => {
            // Single-use token is immediately exchanged once for the 30-min cookie;
            // any future request after session expiry must reset for a fresh token.
            latestTokenRef.current = null
            needsResetRef.current = true
            void exchangeTurnstileToken(token)
            resolveAll(token)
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

    registerTurnstileRequester(() => {
      if (latestTokenRef.current && !needsResetRef.current) {
        const tok = latestTokenRef.current
        needsResetRef.current = true
        return Promise.resolve(tok)
      }

      return new Promise<string | null>((resolve) => {
        const timeout = setTimeout(() => {
          const idx = pendingRef.current.indexOf(onToken)
          if (idx !== -1) pendingRef.current.splice(idx, 1)
          resolve(null)
        }, 12_000)

        const onToken = (tok: string | null) => {
          clearTimeout(timeout)
          resolve(tok)
        }

        pendingRef.current.push(onToken)

        // If the widget is already mounted and its previous token was used/expired,
        // reset it so Turnstile issues a fresh token automatically.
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
        } else if (window.turnstile && !widgetIdRef.current) {
          mountWidget()
        }
        // Otherwise: script is still loading or initial render check is already
        // in progress — onToken will be resolved as soon as callback fires.
      })
    })

    if (window.turnstile) {
      mountWidget()
    } else {
      const existing = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null
      if (existing) {
        existing.addEventListener('load', mountWidget, { once: true })
      } else {
        const s = document.createElement('script')
        s.id = SCRIPT_ID
        s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
        s.async = true
        s.defer = true
        s.onload = mountWidget
        s.onerror = () => resolveAll(null)
        document.head.appendChild(s)
      }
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
