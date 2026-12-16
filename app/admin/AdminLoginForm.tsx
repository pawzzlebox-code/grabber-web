'use client'

import { useState } from 'react'
import { AlertCircle, Shield } from 'lucide-react'

export default function AdminLoginForm() {
  const [secret, setSecret] = useState('')
  const [authErr, setAuthErr] = useState('')
  const [signingIn, setSigningIn] = useState(false)

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setSigningIn(true)
    setAuthErr('')
    try {
      const res = await fetch('/api/admin/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ secret }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setAuthErr(body.error || 'Sign in failed.')
        return
      }
      setSecret('')
      window.location.reload()
    } catch {
      setAuthErr('Network error — could not sign in.')
    } finally {
      setSigningIn(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <div className="app-shell w-full max-w-sm p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Shield size={18} className="text-white" />
          <h1 className="pixel-head text-sm font-bold uppercase tracking-[0.2em]">Sign In</h1>
        </div>
        <form onSubmit={handleLogin} className="panel p-4 space-y-3">
          <input
            type="text"
            name="username"
            autoComplete="username"
            defaultValue="admin"
            readOnly
            tabIndex={-1}
            aria-hidden="true"
            className="sr-only"
          />
          <label className="block space-y-1.5">
            <span className="text-[10px] font-bold uppercase tracking-wider text-text-muted">Access Key</span>
            <input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder="Enter access key"
              autoComplete="current-password"
              className="w-full h-10 px-3 text-xs inset-field focus:outline-none font-mono"
            />
          </label>
          {authErr && (
            <p className="text-xs font-semibold text-danger flex items-center gap-1.5">
              <AlertCircle size={14} /> {authErr}
            </p>
          )}
          <button
            type="submit"
            disabled={!secret.trim() || signingIn}
            className="w-full h-10 raised text-xs font-bold uppercase tracking-wider"
          >
            {signingIn ? 'Checking…' : 'Continue'}
          </button>
        </form>
      </div>
    </div>
  )
}
