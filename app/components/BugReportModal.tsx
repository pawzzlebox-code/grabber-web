'use client'

import { useState } from 'react'
import { Bug, Sparkles, X, Check, AlertCircle } from 'lucide-react'
import { checkFeedbackRespectful } from '@/lib/moderation'
import {
  TurnstileChallengeError,
  ensureTurnstileSession,
  observeTurnstileResponse,
  releaseTurnstileAttempt,
  resetTurnstileSession,
} from '@/lib/turnstile-client'

interface BugReportModalProps {
  initialKind?: 'bug' | 'feature'
  initialUrl?: string
  initialError?: string
  webCodecsSupported: boolean
  onClose: () => void
}

const BUG_CATEGORIES = [
  'Link failed to fetch',
  'Download stuck / failed',
  "Won't save to Photos",
  'Audio / quality issue',
  'Photo / carousel issue',
  'Slow / rate limited',
  'Other bug',
]

const FEATURE_CATEGORIES = [
  'New site support',
  'iPhone / Shortcut',
  'Quality / format',
  'UI / workflow',
  'Other idea',
]

function detectPlatformLabel(): string {
  if (typeof navigator === 'undefined') return 'Unknown'
  const ua = navigator.userAgent
  if (/iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    return /CriOS/.test(ua) ? 'iOS Chrome' : 'iOS Safari'
  }
  if (/Android/.test(ua)) return 'Android'
  if (/Mac/.test(ua)) return 'macOS'
  if (/Windows/.test(ua)) return 'Windows'
  if (/Linux/.test(ua)) return 'Linux'
  return 'Browser'
}

export default function BugReportModal({
  initialKind,
  initialUrl = '',
  initialError = '',
  webCodecsSupported,
  onClose,
}: BugReportModalProps) {
  const defaultKind: 'bug' | 'feature' = initialKind || (initialError ? 'bug' : 'feature')
  const [kind, setKind] = useState<'bug' | 'feature'>(defaultKind)
  const [category, setCategory] = useState<string>('')
  const [reportUrl, setReportUrl] = useState(initialUrl)
  const [note, setNote] = useState('')
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)
  const [err, setErr] = useState('')

  const categories = kind === 'feature' ? FEATURE_CATEGORIES : BUG_CATEGORIES

  const switchKind = (next: 'bug' | 'feature') => {
    setKind(next)
    setCategory('')
    setErr('')
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (kind === 'feature' && !note.trim() && !category) {
      setErr('Pick a topic or share a quick idea.')
      return
    }
    if (kind === 'bug' && !note.trim() && !category && !reportUrl.trim() && !initialError) {
      setErr('Pick what went wrong, add the link, or write a short note.')
      return
    }

    const mod = checkFeedbackRespectful(note)
    if (!mod.ok) {
      setErr(mod.reason || 'Please keep feedback constructive and respectful.')
      return
    }

    setSending(true)
    setErr('')
    try {
      const payload = JSON.stringify({
        kind,
        category: category || undefined,
        note: note.trim(),
        url: kind === 'bug' ? (reportUrl.trim() || undefined) : undefined,
        errorText: kind === 'bug' ? (initialError || undefined) : undefined,
        platform: detectPlatformLabel(),
        webCodecs: webCodecsSupported,
      })

      let turnstileToken = await ensureTurnstileSession()
      const postReport = async (tok: string | null) => {
        const hdrs: Record<string, string> = { 'Content-Type': 'application/json' }
        if (tok) hdrs['x-turnstile-token'] = tok
        try {
          return await fetch('/api/report', {
            method: 'POST',
            headers: hdrs,
            credentials: 'same-origin',
            body: payload,
          })
        } catch (e) {
          releaseTurnstileAttempt()
          throw e
        }
      }

      let res = await postReport(turnstileToken)
      observeTurnstileResponse(res)
      if (res.status === 403) {
        resetTurnstileSession()
        turnstileToken = await ensureTurnstileSession()
        res = await postReport(turnstileToken)
        observeTurnstileResponse(res)
      }

      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setErr(data.error || 'Could not send feedback. Please try again.')
        return
      }
      setSent(true)
      setTimeout(onClose, 1500)
    } catch (e: any) {
      if (e instanceof TurnstileChallengeError) {
        setErr(e.message)
      } else {
        setErr('Network error — could not send feedback.')
      }
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-backdrop-in" onClick={onClose} />
      <div className="relative w-full max-w-md sheet-panel p-4 space-y-3 animate-sheet-up">
        <div className="flex items-center justify-between gap-2">
          <p className="pixel-head text-xs font-bold uppercase tracking-[0.2em] flex items-center gap-1.5">
            {kind === 'feature' ? <Sparkles size={14} /> : <Bug size={14} />}
            {kind === 'feature' ? 'Suggest a Feature' : 'Report a Bug'}
          </p>
          <button onClick={onClose} className="raised h-7 w-7 grid place-items-center" aria-label="Close">
            <X size={14} />
          </button>
        </div>

        {sent ? (
          <div className="panel p-4 text-center space-y-2">
            <Check size={24} className="mx-auto text-success" />
            <p className="text-sm font-semibold text-text-primary">
              {kind === 'feature' ? 'Thanks for the idea!' : 'Thanks — bug report received!'}
            </p>
            <p className="text-xs text-text-muted">
              No account needed. Every constructive note helps make Grabber better.
            </p>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            {/* Mode tabs: Suggest Feature vs Report Bug */}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => switchKind('feature')}
                className={`h-8 px-2 text-[10px] font-bold flex items-center justify-center gap-1.5 ${
                  kind === 'feature' ? 'raised-sel' : 'raised'
                }`}
              >
                <Sparkles size={12} /> Suggest Feature
              </button>
              <button
                type="button"
                onClick={() => switchKind('bug')}
                className={`h-8 px-2 text-[10px] font-bold flex items-center justify-center gap-1.5 ${
                  kind === 'bug' ? 'raised-sel' : 'raised'
                }`}
              >
                <Bug size={12} /> Report Bug
              </button>
            </div>

            <p className="text-[11px] text-text-secondary">
              Built by one indie dev — constructive ideas &amp; bug reports are always welcome.
            </p>

            {/* Quick preset chips */}
            <div className="space-y-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-text-muted">
                {kind === 'feature' ? 'Topic (optional)' : 'What went wrong?'}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {categories.map((cat) => {
                  const selected = category === cat
                  return (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setCategory(selected ? '' : cat)}
                      className={`px-2 py-1 text-[10px] font-bold ${selected ? 'raised-sel' : 'raised'}`}
                      style={{ textTransform: 'none', letterSpacing: 'normal' }}
                    >
                      {cat}
                    </button>
                  )
                })}
              </div>
            </div>

            {kind === 'bug' && initialError && (
              <div className="bg-surface-2/70 border border-subtle p-2 text-[11px] font-mono text-danger break-words">
                Auto-attached error: {initialError}
              </div>
            )}

            {kind === 'bug' && (
              <label className="block space-y-1">
                <span className="text-[10px] font-bold uppercase tracking-wider text-text-muted">
                  Link that failed (optional)
                </span>
                <input
                  type="url"
                  value={reportUrl}
                  onChange={(e) => setReportUrl(e.target.value)}
                  placeholder="https://..."
                  className="w-full h-9 px-3 text-xs inset-field focus:outline-none"
                />
              </label>
            )}

            <label className="block space-y-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-text-muted">
                {kind === 'feature' ? 'Your idea' : 'Details (optional)'}
              </span>
              <textarea
                rows={3}
                value={note}
                onChange={(e) => { setNote(e.target.value); if (err) setErr('') }}
                placeholder={
                  kind === 'feature'
                    ? 'e.g. Support for Threads videos, MP3 bitrate picker, or a quicker iOS share flow...'
                    : "e.g. Stuck at 50% on iPhone Safari, or wouldn't save to Photos..."
                }
                maxLength={600}
                className="w-full p-2.5 text-xs inset-field focus:outline-none resize-none"
              />
            </label>

            {err && (
              <p className="text-xs font-semibold text-danger flex items-start gap-1.5">
                <AlertCircle size={13} className="mt-0.5 flex-shrink-0" /> <span>{err}</span>
              </p>
            )}

            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-[10px] text-text-muted">
                {kind === 'bug' ? `Includes ${detectPlatformLabel()} · no personal info` : 'Keep it kind & constructive'}
              </span>
              <button
                type="submit"
                disabled={sending}
                className="raised-accent px-4 h-9 text-xs font-bold uppercase tracking-wider flex-shrink-0"
              >
                {sending ? 'Sending…' : 'Send'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}
