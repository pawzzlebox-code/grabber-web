'use client'

import { useState } from 'react'
import { Bug, X, Check, AlertCircle } from 'lucide-react'

interface BugReportModalProps {
  initialUrl?: string
  initialError?: string
  webCodecsSupported: boolean
  onClose: () => void
}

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
  initialUrl = '',
  initialError = '',
  webCodecsSupported,
  onClose,
}: BugReportModalProps) {
  const [reportUrl, setReportUrl] = useState(initialUrl)
  const [note, setNote] = useState('')
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)
  const [err, setErr] = useState('')

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!note.trim() && !reportUrl.trim() && !initialError) {
      setErr('Add a quick note or the link that failed.')
      return
    }
    setSending(true)
    setErr('')
    try {
      const res = await fetch('/api/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          note: note.trim(),
          url: reportUrl.trim() || undefined,
          errorText: initialError || undefined,
          platform: detectPlatformLabel(),
          webCodecs: webCodecsSupported,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setErr(data.error || 'Could not send report. Please try again.')
        return
      }
      setSent(true)
      setTimeout(onClose, 1400)
    } catch {
      setErr('Network error — could not send report.')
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
            <Bug size={14} /> Report a Bug
          </p>
          <button onClick={onClose} className="raised h-7 w-7 grid place-items-center" aria-label="Close">
            <X size={14} />
          </button>
        </div>

        {sent ? (
          <div className="panel p-4 text-center space-y-2">
            <Check size={24} className="mx-auto text-success" />
            <p className="text-sm font-semibold text-text-primary">Thanks — report received!</p>
            <p className="text-xs text-text-muted">No account or email needed. We&apos;ll look into it.</p>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            {initialError && (
              <div className="bg-surface-2/70 border border-subtle p-2 text-[11px] font-mono text-danger break-words">
                Auto-attached error: {initialError}
              </div>
            )}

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

            <label className="block space-y-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-text-muted">
                What happened? (optional if error attached)
              </span>
              <textarea
                rows={3}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="e.g. Stuck at 50% on iPhone Safari, or wouldn't save to Photos"
                maxLength={1000}
                autoFocus
                className="w-full p-2.5 text-xs inset-field focus:outline-none resize-none"
              />
            </label>

            {err && (
              <p className="text-xs font-semibold text-danger flex items-center gap-1.5">
                <AlertCircle size={13} /> {err}
              </p>
            )}

            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-[10px] text-text-muted">
                Includes device type ({detectPlatformLabel()}) · no personal info
              </span>
              <button
                type="submit"
                disabled={sending}
                className="raised px-4 h-9 text-xs font-bold uppercase tracking-wider flex-shrink-0"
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
