'use client'

import { useCallback, useEffect, useState } from 'react'
import { RefreshCw, LogOut, Trash2, Check, RotateCcw, AlertCircle, Shield, Bug, Activity } from 'lucide-react'

type PlatformKey = 'youtube' | 'x' | 'instagram' | 'tiktok' | 'other'
type WindowKey = 'today' | 'last7d' | 'last30d' | 'allTime'

interface Bucket {
  date?: string
  info: number
  download: number
  direct: number
  photo: number
  error: number
  bySite: Record<PlatformKey, { ok: number; err: number }>
}

interface BugReport {
  id: string
  createdAt: number
  status: 'open' | 'resolved'
  kind?: 'bug' | 'feature'
  category?: string
  note: string
  url?: string
  errorText?: string
  platform?: string
  webCodecs?: boolean
  userAgent?: string
}

interface ActivityEntry {
  id: string
  at: number
  kind: 'info' | 'download' | 'direct' | 'photo' | 'error'
  stage: 'info' | 'download' | 'photo' | 'direct' | 'webcodecs' | 'share'
  platform: PlatformKey
  ok: boolean
  url?: string
  detail?: string
  ms?: number
  device?: string
}

interface AdminStatsPayload {
  analytics: {
    today: Bucket
    last7d: Bucket
    last30d: Bucket
    allTime: Bucket
    recentDays: Array<Bucket & { date: string }>
    topErrors: Array<{ reason: string; count: number }>
    openReports: number
    totalReports: number
    maintenance: { enabled: boolean; message: string }
  }
  reports: BugReport[]
  activity?: ActivityEntry[]
  system: {
    activeVideoJobs: number
    activePhotoJobs: number
    pools: {
      info: { size: number; ready: number; busy: number; queued: number; maxQueue: number }
      download: { size: number; ready: number; busy: number; queued: number; maxQueue: number }
    }
    tempBytes: number
    diskFreeBytes: number | null
    diskTotalBytes: number | null
    rssBytes: number
    heapUsedBytes: number
    uptimeSec: number
    nodeVersion: string
  }
}

function fmtBytes(n: number | null | undefined): string {
  if (!n || n <= 0) return '0 B'
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`
  return `${n} B`
}

function fmtUptime(sec: number): string {
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

function fmtAge(ts: number): string {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diff < 60) return `${diff}s ago`
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return `${Math.floor(diff / 86400)}d ago`
}

const SITE_LABELS: Record<PlatformKey, string> = {
  youtube: 'YouTube',
  x: 'X / Twitter',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  other: 'Other',
}

export default function AdminDashboard() {
  const [authChecked, setAuthChecked] = useState(false)
  const [configured, setConfigured] = useState(true)
  const [authed, setAuthed] = useState(false)
  const [secret, setSecret] = useState('')
  const [authErr, setAuthErr] = useState('')
  const [signingIn, setSigningIn] = useState(false)

  const [data, setData] = useState<AdminStatsPayload | null>(null)
  const [windowKey, setWindowKey] = useState<WindowKey>('today')
  const [reportFilter, setReportFilter] = useState<'open' | 'all'>('open')
  const [activityFilter, setActivityFilter] = useState<'all' | 'errors' | 'downloads'>('all')
  const [maintMsg, setMaintMsg] = useState('')
  const [maintDirty, setMaintDirty] = useState(false)
  const [actionNote, setActionNote] = useState('')
  const [loading, setLoading] = useState(false)

  const loadStats = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/admin/stats', { cache: 'no-store' })
      if (res.status === 401) {
        setAuthed(false)
        return
      }
      if (!res.ok) return
      const payload = (await res.json()) as AdminStatsPayload
      setData(payload)
      if (!maintDirty) setMaintMsg(payload.analytics.maintenance.message)
    } finally {
      setLoading(false)
    }
  }, [maintDirty])

  useEffect(() => {
    fetch('/api/admin/auth', { cache: 'no-store' })
      .then(r => r.json())
      .then((d) => {
        setConfigured(Boolean(d.configured))
        setAuthed(Boolean(d.authenticated))
      })
      .catch(() => {})
      .finally(() => setAuthChecked(true))
  }, [])

  useEffect(() => {
    if (!authed) return
    loadStats()
    const timer = setInterval(loadStats, 15_000)
    return () => clearInterval(timer)
  }, [authed, loadStats])

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setSigningIn(true)
    setAuthErr('')
    try {
      const res = await fetch('/api/admin/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setAuthErr(body.error || 'Sign in failed.')
        return
      }
      setSecret('')
      setAuthed(true)
    } finally {
      setSigningIn(false)
    }
  }

  const handleLogout = async () => {
    await fetch('/api/admin/auth', { method: 'DELETE' }).catch(() => {})
    setAuthed(false)
    setData(null)
  }

  const flashNote = (msg: string) => {
    setActionNote(msg)
    setTimeout(() => setActionNote(''), 3000)
  }

  const runAction = async (body: Record<string, unknown>, label: string) => {
    const res = await fetch('/api/admin/actions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (res.ok) {
      flashNote(label)
      setMaintDirty(false)
      loadStats()
    } else {
      flashNote('Action failed.')
    }
  }

  const toggleReport = async (r: BugReport) => {
    const next = r.status === 'open' ? 'resolved' : 'open'
    const res = await fetch(`/api/admin/reports/${r.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: next }),
    })
    if (res.ok) loadStats()
  }

  const deleteReport = async (id: string) => {
    const res = await fetch(`/api/admin/reports/${id}`, { method: 'DELETE' })
    if (res.ok) loadStats()
  }

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <div className="panel px-6 py-4 text-xs text-text-secondary">Loading admin…</div>
      </div>
    )
  }

  if (!authed) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <div className="app-shell w-full max-w-sm p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Shield size={18} className="text-white" />
            <h1 className="pixel-head text-sm font-bold uppercase tracking-[0.2em]">Grabber Admin</h1>
          </div>

          {!configured ? (
            <div className="panel p-4 text-xs text-text-primary space-y-2">
              <p className="font-semibold text-danger">Admin panel is disabled.</p>
              <p className="text-text-muted">
                Set <code className="font-mono">ADMIN_SECRET</code> (at least 8 characters) in <code className="font-mono">.env.public</code> and restart the server to enable it.
              </p>
            </div>
          ) : (
            <form onSubmit={handleLogin} className="panel p-4 space-y-3">
              <label className="block space-y-1.5">
                <span className="text-[10px] font-bold uppercase tracking-wider text-text-muted">Admin Secret</span>
                <input
                  type="password"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder="Enter ADMIN_SECRET"
                  autoFocus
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
                {signingIn ? 'Checking…' : 'Unlock Dashboard'}
              </button>
            </form>
          )}
        </div>
      </div>
    )
  }

  const bucket = data?.analytics[windowKey]
  const reports = (data?.reports || []).filter(r => reportFilter === 'all' || r.status === 'open')
  const allActivity = data?.activity || []
  const activity = allActivity.filter(a => {
    if (activityFilter === 'errors') return !a.ok
    if (activityFilter === 'downloads') return a.stage === 'download' || a.stage === 'direct' || a.stage === 'photo' || a.stage === 'webcodecs'
    return true
  })
  const errorActivityCount = allActivity.filter(a => !a.ok).length
  const sys = data?.system
  const maint = data?.analytics.maintenance

  const totalActions = bucket ? bucket.download + bucket.direct + bucket.photo : 0
  const totalAttempts = bucket ? totalActions + bucket.error : 0
  const successPct = totalAttempts > 0 ? Math.round((totalActions / totalAttempts) * 100) : 100

  const freePct = sys && sys.diskFreeBytes !== null && sys.diskTotalBytes
    ? Math.round((sys.diskFreeBytes / sys.diskTotalBytes) * 100)
    : null

  return (
    <div className="min-h-screen flex flex-col items-center sm:px-4 sm:py-6">
      <div className="app-shell w-full max-w-3xl flex-1 flex flex-col overflow-hidden">
        <header className="w-full px-3 pt-3">
          <div className="toolbar flex items-center justify-between gap-2 px-3 py-1.5">
            <span className="text-xs font-bold uppercase tracking-wider text-text-primary flex items-center gap-1.5">
              <Shield size={14} /> Grabber Admin
            </span>
            <div className="flex items-center gap-2">
              {actionNote && <span className="text-[10px] font-semibold text-success">{actionNote}</span>}
              <button onClick={loadStats} disabled={loading} className="raised px-2.5 py-1 text-[10px] font-bold flex items-center gap-1">
                <RefreshCw size={11} className={loading ? 'animate-spin' : ''} /> Refresh
              </button>
              <button onClick={handleLogout} className="raised px-2.5 py-1 text-[10px] font-bold text-danger flex items-center gap-1">
                <LogOut size={11} /> Sign out
              </button>
            </div>
          </div>
        </header>

        <main className="flex-1 p-4 space-y-4">
          {/* Time window selector + KPI cards */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="pixel-head text-xs font-bold uppercase tracking-[0.2em]">Traffic &amp; Usage</h2>
              <div className="flex gap-1">
                {([
                  ['today', 'Today'],
                  ['last7d', '7d'],
                  ['last30d', '30d'],
                  ['allTime', 'All'],
                ] as const).map(([k, label]) => (
                  <button
                    key={k}
                    onClick={() => setWindowKey(k)}
                    className={`px-2.5 py-1 text-[10px] font-bold ${windowKey === k ? 'raised-sel' : 'raised'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {[
                { label: 'Lookups', value: bucket?.info ?? 0 },
                { label: 'Videos', value: bucket?.download ?? 0 },
                { label: 'Photos', value: bucket?.photo ?? 0 },
                { label: 'Errors', value: bucket?.error ?? 0, bad: (bucket?.error ?? 0) > 0 },
                { label: 'Success', value: `${successPct}%` },
              ].map((card) => (
                <div key={card.label} className="panel p-3">
                  <p className="text-[10px] uppercase tracking-wider text-text-muted">{card.label}</p>
                  <p className={`text-xl font-bold font-mono mt-1 ${card.bad ? 'text-danger' : 'text-text-primary'}`}>
                    {card.value}
                  </p>
                </div>
              ))}
            </div>
          </section>

          {/* Live System Health */}
          {sys && (
            <section className="panel p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary">Live Server</h2>
                <span className="text-[10px] font-mono text-text-muted">
                  Uptime {fmtUptime(sys.uptimeSec)} · RSS {fmtBytes(sys.rssBytes)} · {sys.nodeVersion}
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
                <div className="bg-surface-2/60 p-2 border border-subtle">
                  <p className="text-[10px] text-text-muted uppercase">Active Jobs</p>
                  <p className="font-bold text-text-primary">{sys.activeVideoJobs} vid · {sys.activePhotoJobs} photo</p>
                </div>
                <div className="bg-surface-2/60 p-2 border border-subtle">
                  <p className="text-[10px] text-text-muted uppercase">Info Pool</p>
                  <p className="font-bold text-text-primary">
                    {sys.pools.info.busy}/{sys.pools.info.size} busy (q:{sys.pools.info.queued})
                  </p>
                </div>
                <div className="bg-surface-2/60 p-2 border border-subtle">
                  <p className="text-[10px] text-text-muted uppercase">Download Pool</p>
                  <p className="font-bold text-text-primary">
                    {sys.pools.download.busy}/{sys.pools.download.size} busy (q:{sys.pools.download.queued})
                  </p>
                </div>
                <div className="bg-surface-2/60 p-2 border border-subtle">
                  <p className="text-[10px] text-text-muted uppercase">Temp / Disk Free</p>
                  <p className="font-bold text-text-primary">
                    {fmtBytes(sys.tempBytes)} / {freePct !== null ? `${freePct}%` : '—'}
                  </p>
                </div>
              </div>
            </section>
          )}

          {/* Platform Breakdown + Top Errors */}
          <div className="grid sm:grid-cols-2 gap-3">
            <section className="panel p-3.5 space-y-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary">By Platform ({windowKey})</h2>
              <div className="space-y-1.5 text-xs">
                {(Object.keys(SITE_LABELS) as PlatformKey[]).map((site) => {
                  const row = bucket?.bySite[site] || { ok: 0, err: 0 }
                  const tot = row.ok + row.err
                  const pct = tot > 0 ? Math.round((row.ok / tot) * 100) : 100
                  return (
                    <div key={site} className="space-y-0.5">
                      <div className="flex justify-between font-mono text-[11px]">
                        <span className="font-semibold text-text-primary">{SITE_LABELS[site]}</span>
                        <span className="text-text-muted">
                          {row.ok} ok · <span className={row.err > 0 ? 'text-danger font-semibold' : ''}>{row.err} err</span>
                          {tot > 0 ? ` (${pct}%)` : ''}
                        </span>
                      </div>
                      <div className="tbar-track h-2">
                        <div
                          className={`tbar-fill ${pct < 70 && tot > 0 ? 'text-danger' : 'text-success'}`}
                          style={{ width: `${tot > 0 ? pct : 0}%` }}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>

            <section className="panel p-3.5 space-y-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary">Top Error Reasons</h2>
              {!data?.analytics.topErrors.length ? (
                <p className="text-xs text-text-muted">No errors recorded yet.</p>
              ) : (
                <ul className="space-y-1 text-xs font-mono">
                  {data.analytics.topErrors.map((e) => (
                    <li key={e.reason} className="flex justify-between gap-2">
                      <span className="truncate text-text-secondary">{e.reason}</span>
                      <span className="font-bold text-danger flex-shrink-0">{e.count}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>

          {/* Live Activity Log (every lookup, download, and silent failure — last 150) */}
          <section className="panel p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary flex items-center gap-1.5">
                <Activity size={14} /> Live Activity Log ({allActivity.length} recent · {errorActivityCount} failed)
              </h2>
              <div className="flex flex-wrap items-center gap-1">
                {([
                  ['all', 'All'],
                  ['errors', `Errors (${errorActivityCount})`],
                  ['downloads', 'Downloads'],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    onClick={() => setActivityFilter(key)}
                    className={`px-2 py-0.5 text-[10px] font-bold ${activityFilter === key ? 'raised-sel' : 'raised'}`}
                  >
                    {label}
                  </button>
                ))}
                {allActivity.length > 0 && (
                  <button
                    onClick={() => runAction({ action: 'clear-activity' }, 'Activity log cleared.')}
                    className="raised px-2 py-0.5 text-[10px] font-bold text-danger ml-1"
                    title="Clear activity log"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {activity.length === 0 ? (
              <p className="text-xs text-text-muted">
                {activityFilter === 'errors' ? 'No failures logged yet.' : 'No activity logged yet.'}
              </p>
            ) : (
              <div className="space-y-1.5 max-h-96 overflow-y-auto pr-1">
                {activity.map((item) => (
                  <div
                    key={item.id}
                    className="p-2 border border-subtle bg-surface-2/60 space-y-1 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px] font-mono text-text-muted">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`px-1.5 py-0.5 font-bold uppercase ${item.ok ? 'bg-success/20 text-success' : 'bg-danger/20 text-danger'}`}>
                          {item.ok ? 'OK' : 'FAIL'}
                        </span>
                        <span className="px-1.5 py-0.5 bg-surface border border-subtle text-text-primary font-bold uppercase">
                          {item.stage}
                        </span>
                        <span className="font-semibold text-text-secondary uppercase">
                          {SITE_LABELS[item.platform] || item.platform}
                        </span>
                        {typeof item.ms === 'number' && <span>· {item.ms >= 1000 ? `${(item.ms / 1000).toFixed(2)}s` : `${item.ms}ms`}</span>}
                        {item.device && <span>· {item.device}</span>}
                      </div>
                      <span>{fmtAge(item.at)}</span>
                    </div>
                    {item.url && (
                      <p className="text-[11px] font-mono text-accent truncate">
                        <a href={item.url} target="_blank" rel="noopener noreferrer" className="hover:underline">{item.url}</a>
                      </p>
                    )}
                    {item.detail && (
                      <p className={`text-[11px] font-mono break-words ${item.ok ? 'text-text-secondary' : 'text-danger font-semibold'}`}>
                        {item.detail}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Feedback & Bug Reports Inbox */}
          <section className="panel p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary flex items-center gap-1.5">
                <Bug size={14} /> Feedback &amp; Bugs ({data?.analytics.openReports ?? 0} open / {data?.analytics.totalReports ?? 0} total)
              </h2>
              <div className="flex gap-1">
                <button
                  onClick={() => setReportFilter('open')}
                  className={`px-2 py-0.5 text-[10px] font-bold ${reportFilter === 'open' ? 'raised-sel' : 'raised'}`}
                >
                  Open
                </button>
                <button
                  onClick={() => setReportFilter('all')}
                  className={`px-2 py-0.5 text-[10px] font-bold ${reportFilter === 'all' ? 'raised-sel' : 'raised'}`}
                >
                  All
                </button>
              </div>
            </div>

            {reports.length === 0 ? (
              <p className="text-xs text-text-muted">
                {reportFilter === 'open' ? 'No open bug reports.' : 'No bug reports submitted yet.'}
              </p>
            ) : (
              <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
                {reports.map((r) => (
                  <div
                    key={r.id}
                    className={`p-2.5 border border-subtle bg-surface-2/60 space-y-1.5 text-xs ${r.status === 'resolved' ? 'opacity-65' : ''}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono text-text-muted">
                        <span className={`px-1.5 py-0.5 font-bold uppercase ${r.kind === 'feature' ? 'bg-accent/20 text-accent' : 'bg-danger/15 text-danger'}`}>
                          {r.kind === 'feature' ? 'idea' : 'bug'}
                        </span>
                        <span className={`px-1.5 py-0.5 font-bold uppercase ${r.status === 'open' ? 'bg-danger/20 text-danger' : 'bg-success/20 text-success'}`}>
                          {r.status}
                        </span>
                        {r.category && (
                          <span className="px-1.5 py-0.5 bg-surface border border-subtle text-text-primary font-semibold">
                            {r.category}
                          </span>
                        )}
                        <span>{fmtAge(r.createdAt)}</span>
                        {r.platform && <span>· {r.platform}</span>}
                        {typeof r.webCodecs === 'boolean' && <span>· WebCodecs:{r.webCodecs ? 'yes' : 'no'}</span>}
                      </div>
                      <div className="flex items-center gap-1 flex-shrink-0">
                        <button
                          onClick={() => toggleReport(r)}
                          className="raised px-2 py-0.5 text-[10px] font-bold flex items-center gap-1"
                          title={r.status === 'open' ? 'Mark resolved' : 'Reopen'}
                        >
                          {r.status === 'open' ? <><Check size={11} /> Resolve</> : <><RotateCcw size={11} /> Reopen</>}
                        </button>
                        <button
                          onClick={() => deleteReport(r.id)}
                          className="raised px-1.5 py-0.5 text-[10px] text-danger"
                          title="Delete report"
                          aria-label="Delete report"
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                    <p className="text-text-primary whitespace-pre-wrap break-words">{r.note}</p>
                    {r.url && (
                      <p className="text-[11px] font-mono text-accent truncate">
                        <a href={r.url} target="_blank" rel="noopener noreferrer" className="hover:underline">{r.url}</a>
                      </p>
                    )}
                    {r.errorText && (
                      <p className="text-[11px] font-mono text-danger break-words">Error: {r.errorText}</p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Controls: Maintenance Mode & Quick Actions */}
          <section className="panel p-3.5 space-y-3">
            <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary">Controls</h2>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold text-text-primary">Maintenance mode</p>
                  <p className="text-[11px] text-text-muted">Returns HTTP 503 with the message below for all new lookups &amp; downloads</p>
                </div>
                <button
                  onClick={() => runAction(
                    { action: 'maintenance', enabled: !maint?.enabled, message: maintMsg },
                    maint?.enabled ? 'Maintenance disabled.' : 'Maintenance enabled.',
                  )}
                  className={`px-3 py-1.5 text-[10px] font-bold ${maint?.enabled ? 'raised-sel' : 'raised'}`}
                >
                  {maint?.enabled ? 'ON — Turn Off' : 'OFF — Turn On'}
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={maintMsg}
                  onChange={(e) => { setMaintMsg(e.target.value); setMaintDirty(true) }}
                  className="flex-1 h-9 px-3 text-xs inset-field focus:outline-none"
                  placeholder="Maintenance banner message"
                />
                <button
                  onClick={() => runAction({ action: 'maintenance', message: maintMsg }, 'Message saved.')}
                  className="raised px-3 h-9 text-[10px] font-bold"
                >
                  Save
                </button>
              </div>
            </div>

            <div className="flex flex-wrap gap-2 pt-2 border-t border-subtle">
              <button
                onClick={() => runAction({ action: 'clear-temp' }, 'Temp files reclaimed.')}
                className="raised px-3 py-1.5 text-[10px] font-bold"
              >
                Reclaim finished temp files
              </button>
              <button
                onClick={() => runAction({ action: 'clear-cache' }, 'Info cache cleared.')}
                className="raised px-3 py-1.5 text-[10px] font-bold"
              >
                Flush URL info cache
              </button>
            </div>
          </section>
        </main>
      </div>
    </div>
  )
}
