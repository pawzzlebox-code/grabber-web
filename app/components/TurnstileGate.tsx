'use client'

import { useEffect, useRef } from 'react'
import {
  TURNSTILE_SITE_KEY,
  markTurnstileVerified,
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
 * Invisible Cloudflare Turnstile widget mounted once at app root.
 * Renders nothing when NEXT_PUBLIC_TURNSTILE_SITE_KEY is not configured.
 */
export default function TurnstileGate() {
  const containerRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | null>(null)
  const pendingRef = useRef<Array<(token: string | null) => void>>([])
  const cachedTokenRef = useRef<string | null>(null)

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return

    let disposed = false

    const resolveAll = (token: string | null) => {
      const waiters = pendingRef.current.splice(0)
      for (const fn of waiters) fn(token)
    }

    const mountWidget = () => {
      if (disposed || !containerRef.current || !window.turnstile || widgetIdRef.current) return
      widgetIdRef.current = window.turnstile.render(containerRef.current, {
        sitekey: TURNSTILE_SITE_KEY,
        size: 'invisible',
        execution: 'execute',
        callback: (token: string) => {
          cachedTokenRef.current = token
          resolveAll(token)
          // Proactively exchange for the 30-min HttpOnly cookie in the background
          fetch('/api/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token }),
            credentials: 'same-origin',
          })
            .then((r) => { if (r.ok) markTurnstileVerified() })
            .catch(() => {})
        },
        'error-callback': () => {
          cachedTokenRef.current = null
          resolveAll(null)
        },
        'expired-callback': () => {
          cachedTokenRef.current = null
        },
      })
    }

    registerTurnstileRequester(() => {
      if (cachedTokenRef.current) {
        const tok = cachedTokenRef.current
        cachedTokenRef.current = null
        return Promise.resolve(tok)
      }
      return new Promise<string | null>((resolve) => {
        const timeout = setTimeout(() => resolve(null), 10_000)
        pendingRef.current.push((tok) => {
          clearTimeout(timeout)
          resolve(tok)
        })
        if (widgetIdRef.current && window.turnstile) {
          try {
            window.turnstile.reset(widgetIdRef.current)
            window.turnstile.execute(widgetIdRef.current)
          } catch {
            clearTimeout(timeout)
            resolve(null)
          }
        } else {
          clearTimeout(timeout)
          resolve(null)
        }
      })
    })

    if (window.turnstile) {
      mountWidget()
    } else if (!document.getElementById(SCRIPT_ID)) {
      const s = document.createElement('script')
      s.id = SCRIPT_ID
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
      s.async = true
      s.defer = true
      s.onload = mountWidget
      document.head.appendChild(s)
    }

    return () => {
      disposed = true
      registerTurnstileRequester(null)
      if (widgetIdRef.current && window.turnstile) {
        try { window.turnstile.remove(widgetIdRef.current) } catch {}
        widgetIdRef.current = null
      }
    }
  }, [])

  if (!TURNSTILE_SITE_KEY) return null
  return <div ref={containerRef} className="hidden" aria-hidden="true" />
}
