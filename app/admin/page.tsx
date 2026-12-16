import type { Metadata } from 'next'
import { headers } from 'next/headers'
import { notFound } from 'next/navigation'
import { Activity, AlertCircle, Bug, LogOut, RefreshCw, Shield } from 'lucide-react'
import { isAdminConfigured, isAdminRequest, verifyCfAccessRequest } from '@/lib/admin-auth'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'Admin',
  robots: { index: false, follow: false },
}

export default async function AdminPage() {
  if (!isAdminConfigured()) {
    notFound()
  }

  const hdrs = await headers()
  if (!(await verifyCfAccessRequest({ headers: hdrs }))) {
    notFound()
  }

  const authed = isAdminRequest({ headers: hdrs })

  if (!authed) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <div className="app-shell w-full max-w-sm p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Shield size={18} className="text-white" />
            <h1 className="pixel-head text-sm font-bold uppercase tracking-[0.2em]">Sign In</h1>
          </div>
          <form id="adm-login-form" className="panel p-4 space-y-3">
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
                id="adm-secret"
                type="password"
                placeholder="Enter access key"
                autoComplete="current-password"
                className="w-full h-10 px-3 text-xs inset-field focus:outline-none font-mono"
              />
            </label>
            <p id="adm-err" hidden className="hidden text-xs font-semibold text-danger items-center gap-1.5">
              <AlertCircle size={14} /> <span id="adm-err-text" />
            </p>
            <button
              id="adm-submit"
              type="submit"
              disabled
              className="w-full h-10 raised text-xs font-bold uppercase tracking-wider"
            >
              Continue
            </button>
          </form>
        </div>
        <script src="/api/admin/ui?v=auth" async />
      </div>
    )
  }

  return (
    <div className="min-h-screen flex flex-col items-center sm:px-4 sm:py-6">
      <div className="app-shell w-full max-w-3xl flex-1 flex flex-col overflow-hidden">
        <header className="w-full px-3 pt-3">
          <div className="toolbar flex items-center justify-between gap-2 px-3 py-1.5">
            <span className="text-xs font-bold uppercase tracking-wider text-text-primary flex items-center gap-1.5">
              <Shield size={14} /> Grabber Admin
            </span>
            <div className="flex items-center gap-2">
              <span id="adm-note" hidden className="hidden text-[10px] font-semibold text-success" />
              <button
                id="adm-refresh"
                type="button"
                className="raised px-2.5 py-1 text-[10px] font-bold flex items-center gap-1"
              >
                <RefreshCw id="adm-refresh-icon" size={11} /> Refresh
              </button>
              <button
                id="adm-logout"
                type="button"
                className="raised px-2.5 py-1 text-[10px] font-bold text-danger flex items-center gap-1"
              >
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
                    type="button"
                    data-win={k}
                    className={`px-2.5 py-1 text-[10px] font-bold ${k === 'today' ? 'raised-sel' : 'raised'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <div className="panel p-3">
                <p className="text-[10px] uppercase tracking-wider text-text-muted">Lookups</p>
                <p id="kpi-info" className="text-xl font-bold font-mono mt-1 text-text-primary">0</p>
              </div>
              <div className="panel p-3">
                <p className="text-[10px] uppercase tracking-wider text-text-muted">Videos</p>
                <p id="kpi-video" className="text-xl font-bold font-mono mt-1 text-text-primary">0</p>
              </div>
              <div className="panel p-3">
                <p className="text-[10px] uppercase tracking-wider text-text-muted">Photos</p>
                <p id="kpi-photo" className="text-xl font-bold font-mono mt-1 text-text-primary">0</p>
              </div>
              <div className="panel p-3">
                <p className="text-[10px] uppercase tracking-wider text-text-muted">Errors</p>
                <p id="kpi-error" className="text-xl font-bold font-mono mt-1 text-text-primary">0</p>
              </div>
              <div className="panel p-3">
                <p className="text-[10px] uppercase tracking-wider text-text-muted">Success</p>
                <p id="kpi-success" className="text-xl font-bold font-mono mt-1 text-text-primary">100%</p>
              </div>
            </div>
          </section>

          {/* Live System Health */}
          <section id="adm-sys-section" hidden className="hidden panel p-3.5 space-y-2.5">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary">Live Server</h2>
              <span id="sys-meta" className="text-[10px] font-mono text-text-muted">
                Uptime 0m · RSS 0 B
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
              <div className="bg-surface-2/60 p-2 border border-subtle">
                <p className="text-[10px] text-text-muted uppercase">Active Jobs</p>
                <p id="sys-jobs" className="font-bold text-text-primary">0 vid · 0 photo</p>
              </div>
              <div className="bg-surface-2/60 p-2 border border-subtle">
                <p className="text-[10px] text-text-muted uppercase">Info Pool</p>
                <p id="sys-info-pool" className="font-bold text-text-primary">0/0 busy (q:0)</p>
              </div>
              <div className="bg-surface-2/60 p-2 border border-subtle">
                <p className="text-[10px] text-text-muted uppercase">Download Pool</p>
                <p id="sys-dl-pool" className="font-bold text-text-primary">0/0 busy (q:0)</p>
              </div>
              <div className="bg-surface-2/60 p-2 border border-subtle">
                <p className="text-[10px] text-text-muted uppercase">Temp / Disk Free</p>
                <p id="sys-disk" className="font-bold text-text-primary">0 B / —</p>
              </div>
            </div>
          </section>

          {/* Platform Breakdown + Top Errors */}
          <div className="grid sm:grid-cols-2 gap-3">
            <section className="panel p-3.5 space-y-2">
              <h2 id="plat-heading" className="text-xs font-bold uppercase tracking-wider text-text-primary">
                By Platform (today)
              </h2>
              <div id="plat-rows" className="space-y-1.5 text-xs" />
            </section>

            <section className="panel p-3.5 space-y-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary">Top Error Reasons</h2>
              <div id="top-errors">
                <p className="text-xs text-text-muted">No errors recorded yet.</p>
              </div>
            </section>
          </div>

          {/* Live Activity Log */}
          <section className="panel p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary flex items-center gap-1.5">
                <Activity size={14} /> <span id="act-summary">Live Activity Log (0 recent · 0 failed)</span>
              </h2>
              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  data-act-filter="all"
                  className="px-2 py-0.5 text-[10px] font-bold raised-sel"
                >
                  All
                </button>
                <button
                  id="act-err-btn"
                  type="button"
                  data-act-filter="errors"
                  className="px-2 py-0.5 text-[10px] font-bold raised"
                >
                  Errors (0)
                </button>
                <button
                  type="button"
                  data-act-filter="downloads"
                  className="px-2 py-0.5 text-[10px] font-bold raised"
                >
                  Downloads
                </button>
                <button
                  id="act-clear"
                  type="button"
                  hidden
                  className="hidden raised px-2 py-0.5 text-[10px] font-bold text-danger ml-1"
                  title="Clear activity log"
                >
                  Clear
                </button>
              </div>
            </div>
            <div id="act-list">
              <p className="text-xs text-text-muted">No activity logged yet.</p>
            </div>
          </section>

          {/* Feedback & Bug Reports Inbox */}
          <section className="panel p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary flex items-center gap-1.5">
                <Bug size={14} /> <span id="rep-summary">Feedback &amp; Bugs (0 open / 0 total)</span>
              </h2>
              <div className="flex gap-1">
                <button
                  type="button"
                  data-rep-filter="open"
                  className="px-2 py-0.5 text-[10px] font-bold raised-sel"
                >
                  Open
                </button>
                <button
                  type="button"
                  data-rep-filter="all"
                  className="px-2 py-0.5 text-[10px] font-bold raised"
                >
                  All
                </button>
              </div>
            </div>
            <div id="rep-list">
              <p className="text-xs text-text-muted">No open bug reports.</p>
            </div>
          </section>

          {/* Controls: Maintenance Mode & Quick Actions */}
          <section className="panel p-3.5 space-y-3">
            <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary">Controls</h2>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold text-text-primary">Maintenance mode</p>
                  <p className="text-[11px] text-text-muted">
                    Returns HTTP 503 with the message below for all new lookups &amp; downloads
                  </p>
                </div>
                <button
                  id="maint-toggle"
                  type="button"
                  className="px-3 py-1.5 text-[10px] font-bold raised"
                >
                  OFF — Turn On
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  id="maint-input"
                  type="text"
                  className="flex-1 h-9 px-3 text-xs inset-field focus:outline-none"
                  placeholder="Maintenance banner message"
                />
                <button
                  id="maint-save"
                  type="button"
                  className="raised px-3 h-9 text-[10px] font-bold"
                >
                  Save
                </button>
              </div>
            </div>

            <div className="flex flex-wrap gap-2 pt-2 border-t border-subtle">
              <button
                id="act-reclaim-temp"
                type="button"
                className="raised px-3 py-1.5 text-[10px] font-bold"
              >
                Reclaim finished temp files
              </button>
              <button
                id="act-flush-cache"
                type="button"
                className="raised px-3 py-1.5 text-[10px] font-bold"
              >
                Flush URL info cache
              </button>
            </div>
          </section>
        </main>
      </div>
      <script src="/api/admin/ui?v=app" async />
    </div>
  )
}
