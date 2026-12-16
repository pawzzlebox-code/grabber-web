// Server-only interactive controller scripts for `/admin`, served exclusively
// from `/api/admin/ui` behind Cloudflare Zero Trust Access (`CF-Access-Jwt-Assertion`)
// and `__Host-grabber_admin` session verification.
//
// Keeping these scripts out of Next.js client-bundled modules guarantees zero
// admin code, route names, or schemas ever appear in `.next/static/` or `webpack-*.js`.

export const ADMIN_LOGIN_SCRIPT = `'use strict';
(function () {
  function hasReactBinding(node) {
    if (!node) return false;
    var keys = Object.keys(node);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf('__react') === 0) return true;
    }
    return false;
  }

  function whenHydrated(anchorId, fn) {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      fn();
      return;
    }
    var started = false;
    function finish() {
      if (started) return;
      started = true;
      fn();
    }
    function waitReact() {
      var deadline = Date.now() + 1200;
      function check() {
        var el = document.getElementById(anchorId);
        if (!el || hasReactBinding(el) || Date.now() >= deadline) {
          finish();
          return;
        }
        setTimeout(check, 16);
      }
      check();
    }
    if (document.readyState === 'complete') {
      waitReact();
    } else {
      window.addEventListener('load', waitReact, { once: true });
    }
  }

  function init() {
    var form = document.getElementById('adm-login-form');
    var input = document.getElementById('adm-secret');
    var errBox = document.getElementById('adm-err');
    var errText = document.getElementById('adm-err-text');
    var btn = document.getElementById('adm-submit');
    if (!form || !input || !errBox || !errText || !btn) return;

    var signingIn = false;
    function setErr(msg) {
      errText.textContent = msg || '';
      if (msg) {
        errBox.hidden = false;
        if (errBox.classList) {
          errBox.classList.remove('hidden');
          errBox.classList.add('flex');
        }
      } else {
        errBox.hidden = true;
        if (errBox.classList) {
          errBox.classList.remove('flex');
          errBox.classList.add('hidden');
        }
      }
    }
    function syncBtn() {
      btn.disabled = signingIn || !input.value.trim();
      btn.textContent = signingIn ? 'Checking\\u2026' : 'Continue';
    }
    input.addEventListener('input', syncBtn);
    setErr('');
    syncBtn();

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var secret = input.value;
      if (signingIn || !secret.trim()) return;
      signingIn = true;
      setErr('');
      syncBtn();

      fetch('/api/admin/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ secret: secret }),
      })
        .then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (body) {
            return { ok: res.ok, body: body };
          });
        })
        .then(function (result) {
          if (!result.ok) {
            setErr((result.body && result.body.error) ? String(result.body.error) : 'Sign in failed.');
            return;
          }
          input.value = '';
          window.location.reload();
        })
        .catch(function () {
          setErr('Network error \\u2014 could not sign in.');
        })
        .finally(function () {
          signingIn = false;
          syncBtn();
        });
    });
  }

  whenHydrated('adm-login-form', init);
})();
`

export const ADMIN_DASHBOARD_SCRIPT = `'use strict';
(function () {
  var SITE_KEYS = ['youtube', 'x', 'instagram', 'tiktok', 'other'];
  var SITE_LABELS = {
    youtube: 'YouTube',
    x: 'X / Twitter',
    instagram: 'Instagram',
    tiktok: 'TikTok',
    other: 'Other',
  };

  function fmtBytes(n) {
    if (!n || n <= 0) return '0 B';
    if (n >= 1e9) return (n / 1e9).toFixed(2) + ' GB';
    if (n >= 1e6) return (n / 1e6).toFixed(1) + ' MB';
    if (n >= 1e3) return (n / 1e3).toFixed(0) + ' KB';
    return n + ' B';
  }

  function fmtUptime(sec) {
    var s = Math.max(0, Number(sec) || 0);
    var d = Math.floor(s / 86400);
    var h = Math.floor((s % 86400) / 3600);
    var m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    return m + 'm';
  }

  function fmtAge(ts) {
    var diff = Math.max(0, Math.floor((Date.now() - Number(ts || 0)) / 1000));
    if (diff < 60) return diff + 's ago';
    if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
    return Math.floor(diff / 86400) + 'd ago';
  }

  function isSafeHttpUrl(raw) {
    return typeof raw === 'string' && /^https?:\\/\\//i.test(raw.trim());
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgIcon(kind) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '11');
    svg.setAttribute('height', '11');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');

    function addPath(d) {
      var p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }

    if (kind === 'check') {
      addPath('M20 6 9 17l-5-5');
    } else if (kind === 'rotate') {
      addPath('M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8');
      addPath('M3 3v5h5');
    } else if (kind === 'trash') {
      addPath('M3 6h18');
      addPath('M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6');
      addPath('M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2');
      addPath('M10 11v6');
      addPath('M14 11v6');
    }
    return svg;
  }

  function renderUrlLine(url) {
    var p = el('p', 'text-[11px] font-mono text-accent truncate');
    if (isSafeHttpUrl(url)) {
      var a = el('a', 'hover:underline', url);
      a.href = url.trim();
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      p.appendChild(a);
    } else {
      p.appendChild(el('span', '', url));
    }
    return p;
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function setHidden(node, hide) {
    if (!node) return;
    node.hidden = !!hide;
    if (node.classList) {
      if (hide) node.classList.add('hidden');
      else node.classList.remove('hidden');
    }
  }

  function hasReactBinding(node) {
    if (!node) return false;
    var keys = Object.keys(node);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf('__react') === 0) return true;
    }
    return false;
  }

  function whenHydrated(anchorId, fn) {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      fn();
      return;
    }
    var started = false;
    function finish() {
      if (started) return;
      started = true;
      fn();
    }
    function waitReact() {
      var deadline = Date.now() + 1200;
      function check() {
        var el = document.getElementById(anchorId);
        if (!el || hasReactBinding(el) || Date.now() >= deadline) {
          finish();
          return;
        }
        setTimeout(check, 16);
      }
      check();
    }
    if (document.readyState === 'complete') {
      waitReact();
    } else {
      window.addEventListener('load', waitReact, { once: true });
    }
  }

  function init() {
    var state = {
      data: null,
      windowKey: 'today',
      reportFilter: 'open',
      activityFilter: 'all',
      maintDirty: false,
      loading: false,
      noteTimer: null,
    };

    var refreshBtn = byId('adm-refresh');
    var logoutBtn = byId('adm-logout');
    if (!refreshBtn || !logoutBtn) return;

    function flashNote(msg) {
      var noteEl = byId('adm-note');
      if (!noteEl) return;
      if (state.noteTimer) clearTimeout(state.noteTimer);
      noteEl.textContent = msg;
      setHidden(noteEl, !msg);
      if (msg) {
        state.noteTimer = setTimeout(function () {
          var cur = byId('adm-note');
          if (cur) {
            cur.textContent = '';
            setHidden(cur, true);
          }
        }, 3000);
      }
    }

    function syncLoadingUi() {
      var rBtn = byId('adm-refresh');
      var refreshIcon = byId('adm-refresh-icon');
      if (rBtn) rBtn.disabled = state.loading;
      if (refreshIcon && refreshIcon.classList) {
        if (state.loading) refreshIcon.classList.add('animate-spin');
        else refreshIcon.classList.remove('animate-spin');
      }
    }

    function render() {
      var kpiInfo = byId('kpi-info');
      var kpiVideo = byId('kpi-video');
      var kpiPhoto = byId('kpi-photo');
      var kpiError = byId('kpi-error');
      var kpiSuccess = byId('kpi-success');
      var sysSection = byId('adm-sys-section');
      var sysMeta = byId('sys-meta');
      var sysJobs = byId('sys-jobs');
      var sysInfoPool = byId('sys-info-pool');
      var sysDlPool = byId('sys-dl-pool');
      var sysDisk = byId('sys-disk');
      var platHeading = byId('plat-heading');
      var platRows = byId('plat-rows');
      var topErrorsBox = byId('top-errors');
      var actSummary = byId('act-summary');
      var actErrBtn = byId('act-err-btn');
      var actClearBtn = byId('act-clear');
      var actListBox = byId('act-list');
      var repSummary = byId('rep-summary');
      var repListBox = byId('rep-list');
      var maintToggleBtn = byId('maint-toggle');
      var maintInput = byId('maint-input');
      var data = state.data;
      var analytics = data && data.analytics ? data.analytics : null;
      var bucket = analytics ? analytics[state.windowKey] : null;

      // Window toggle pills
      var winBtns = document.querySelectorAll('[data-win]');
      for (var i = 0; i < winBtns.length; i++) {
        var wb = winBtns[i];
        var active = wb.getAttribute('data-win') === state.windowKey;
        wb.className = 'px-2.5 py-1 text-[10px] font-bold ' + (active ? 'raised-sel' : 'raised');
      }

      // KPIs
      var infoVal = bucket && typeof bucket.info === 'number' ? bucket.info : 0;
      var dlVal = bucket && typeof bucket.download === 'number' ? bucket.download : 0;
      var directVal = bucket && typeof bucket.direct === 'number' ? bucket.direct : 0;
      var photoVal = bucket && typeof bucket.photo === 'number' ? bucket.photo : 0;
      var errVal = bucket && typeof bucket.error === 'number' ? bucket.error : 0;
      var totalActions = dlVal + directVal + photoVal;
      var totalAttempts = totalActions + errVal;
      var successPct = totalAttempts > 0 ? Math.round((totalActions / totalAttempts) * 100) : 100;

      if (kpiInfo) kpiInfo.textContent = String(infoVal);
      if (kpiVideo) kpiVideo.textContent = String(dlVal);
      if (kpiPhoto) kpiPhoto.textContent = String(photoVal);
      if (kpiError) {
        kpiError.textContent = String(errVal);
        kpiError.className = 'text-xl font-bold font-mono mt-1 ' + (errVal > 0 ? 'text-danger' : 'text-text-primary');
      }
      if (kpiSuccess) kpiSuccess.textContent = successPct + '%';

      // Live Server
      var sys = data && data.system ? data.system : null;
      if (sysSection) {
        if (sys) {
          setHidden(sysSection, false);
          if (sysMeta) {
            sysMeta.textContent = 'Uptime ' + fmtUptime(sys.uptimeSec) + ' \\u00b7 RSS ' + fmtBytes(sys.rssBytes);
          }
          if (sysJobs) {
            sysJobs.textContent = sys.activeVideoJobs + ' vid \\u00b7 ' + sys.activePhotoJobs + ' photo';
          }
          if (sysInfoPool && sys.pools && sys.pools.info) {
            var ip = sys.pools.info;
            sysInfoPool.textContent = ip.busy + '/' + ip.size + ' busy (q:' + ip.queued + ')';
          }
          if (sysDlPool && sys.pools && sys.pools.download) {
            var dp = sys.pools.download;
            sysDlPool.textContent = dp.busy + '/' + dp.size + ' busy (q:' + dp.queued + ')';
          }
          if (sysDisk) {
            var freePct = (sys.diskFreeBytes !== null && sys.diskTotalBytes)
              ? Math.round((sys.diskFreeBytes / sys.diskTotalBytes) * 100)
              : null;
            sysDisk.textContent = fmtBytes(sys.tempBytes) + ' / ' + (freePct !== null ? (freePct + '%') : '\\u2014');
          }
        } else {
          setHidden(sysSection, true);
        }
      }

      // Platform Breakdown
      if (platHeading) platHeading.textContent = 'By Platform (' + state.windowKey + ')';
      if (platRows) {
        platRows.textContent = '';
        for (var sIdx = 0; sIdx < SITE_KEYS.length; sIdx++) {
          var site = SITE_KEYS[sIdx];
          var row = (bucket && bucket.bySite && bucket.bySite[site]) ? bucket.bySite[site] : { ok: 0, err: 0 };
          var tot = row.ok + row.err;
          var pct = tot > 0 ? Math.round((row.ok / tot) * 100) : 100;

          var wrap = el('div', 'space-y-0.5');
          var top = el('div', 'flex justify-between font-mono text-[11px]');
          top.appendChild(el('span', 'font-semibold text-text-primary', SITE_LABELS[site]));

          var counts = el('span', 'text-text-muted');
          counts.appendChild(document.createTextNode(row.ok + ' ok \\u00b7 '));
          counts.appendChild(el('span', row.err > 0 ? 'text-danger font-semibold' : '', row.err + ' err'));
          if (tot > 0) counts.appendChild(document.createTextNode(' (' + pct + '%)'));
          top.appendChild(counts);

          var track = el('div', 'tbar-track h-2');
          var fill = el('div', 'tbar-fill ' + (pct < 70 && tot > 0 ? 'text-danger' : 'text-success'));
          fill.style.width = (tot > 0 ? pct : 0) + '%';
          track.appendChild(fill);

          wrap.appendChild(top);
          wrap.appendChild(track);
          platRows.appendChild(wrap);
        }
      }

      // Top Error Reasons
      if (topErrorsBox) {
        topErrorsBox.textContent = '';
        var topErrors = analytics && Array.isArray(analytics.topErrors) ? analytics.topErrors : [];
        if (topErrors.length === 0) {
          topErrorsBox.appendChild(el('p', 'text-xs text-text-muted', 'No errors recorded yet.'));
        } else {
          var ul = el('ul', 'space-y-1 text-xs font-mono');
          for (var eIdx = 0; eIdx < topErrors.length; eIdx++) {
            var te = topErrors[eIdx];
            var li = el('li', 'flex justify-between gap-2');
            li.appendChild(el('span', 'truncate text-text-secondary', te.reason));
            li.appendChild(el('span', 'font-bold text-danger flex-shrink-0', te.count));
            ul.appendChild(li);
          }
          topErrorsBox.appendChild(ul);
        }
      }

      // Live Activity Log
      var allActivity = data && Array.isArray(data.activity) ? data.activity : [];
      var errorActivityCount = 0;
      for (var aIdx = 0; aIdx < allActivity.length; aIdx++) {
        if (!allActivity[aIdx].ok) errorActivityCount++;
      }
      if (actSummary) {
        actSummary.textContent = 'Live Activity Log (' + allActivity.length + ' recent \\u00b7 ' + errorActivityCount + ' failed)';
      }
      if (actErrBtn) {
        actErrBtn.textContent = 'Errors (' + errorActivityCount + ')';
      }
      if (actClearBtn) {
        setHidden(actClearBtn, allActivity.length === 0);
      }
      var actFilterBtns = document.querySelectorAll('[data-act-filter]');
      for (var af = 0; af < actFilterBtns.length; af++) {
        var ab = actFilterBtns[af];
        var isActSel = ab.getAttribute('data-act-filter') === state.activityFilter;
        ab.className = 'px-2 py-0.5 text-[10px] font-bold ' + (isActSel ? 'raised-sel' : 'raised');
      }
      if (actListBox) {
        actListBox.textContent = '';
        var filteredActivity = allActivity.filter(function (item) {
          if (state.activityFilter === 'errors') return !item.ok;
          if (state.activityFilter === 'downloads') {
            return item.stage === 'download' || item.stage === 'direct' || item.stage === 'photo' || item.stage === 'webcodecs';
          }
          return true;
        });
        if (filteredActivity.length === 0) {
          actListBox.appendChild(
            el('p', 'text-xs text-text-muted', state.activityFilter === 'errors' ? 'No failures logged yet.' : 'No activity logged yet.')
          );
        } else {
          var actScroll = el('div', 'space-y-1.5 max-h-96 overflow-y-auto pr-1');
          for (var fa = 0; fa < filteredActivity.length; fa++) {
            var item = filteredActivity[fa];
            var card = el('div', 'p-2 border border-subtle bg-surface-2/60 space-y-1 text-xs');
            var metaRow = el('div', 'flex flex-wrap items-center justify-between gap-1.5 text-[10px] font-mono text-text-muted');
            var badges = el('div', 'flex flex-wrap items-center gap-1.5');
            badges.appendChild(
              el('span', 'px-1.5 py-0.5 font-bold uppercase ' + (item.ok ? 'bg-success/20 text-success' : 'bg-danger/20 text-danger'), item.ok ? 'OK' : 'FAIL')
            );
            badges.appendChild(
              el('span', 'px-1.5 py-0.5 bg-surface border border-subtle text-text-primary font-bold uppercase', item.stage)
            );
            badges.appendChild(
              el('span', 'font-semibold text-text-secondary uppercase', SITE_LABELS[item.platform] || item.platform)
            );
            if (typeof item.ms === 'number') {
              var msLabel = item.ms >= 1000 ? (item.ms / 1000).toFixed(2) + 's' : item.ms + 'ms';
              badges.appendChild(el('span', '', '\\u00b7 ' + msLabel));
            }
            if (item.device) {
              badges.appendChild(el('span', '', '\\u00b7 ' + item.device));
            }
            metaRow.appendChild(badges);
            metaRow.appendChild(el('span', '', fmtAge(item.at)));
            card.appendChild(metaRow);

            if (item.url) {
              card.appendChild(renderUrlLine(item.url));
            }
            if (item.detail) {
              card.appendChild(
                el('p', 'text-[11px] font-mono break-words ' + (item.ok ? 'text-text-secondary' : 'text-danger font-semibold'), item.detail)
              );
            }
            actScroll.appendChild(card);
          }
          actListBox.appendChild(actScroll);
        }
      }

      // Feedback & Bug Reports
      var openReportsCount = analytics && typeof analytics.openReports === 'number' ? analytics.openReports : 0;
      var totalReportsCount = analytics && typeof analytics.totalReports === 'number' ? analytics.totalReports : 0;
      if (repSummary) {
        repSummary.textContent = 'Feedback & Bugs (' + openReportsCount + ' open / ' + totalReportsCount + ' total)';
      }
      var repFilterBtns = document.querySelectorAll('[data-rep-filter]');
      for (var rf = 0; rf < repFilterBtns.length; rf++) {
        var rb = repFilterBtns[rf];
        var isRepSel = rb.getAttribute('data-rep-filter') === state.reportFilter;
        rb.className = 'px-2 py-0.5 text-[10px] font-bold ' + (isRepSel ? 'raised-sel' : 'raised');
      }
      if (repListBox) {
        repListBox.textContent = '';
        var allReports = data && Array.isArray(data.reports) ? data.reports : [];
        var reports = allReports.filter(function (r) {
          return state.reportFilter === 'all' || r.status === 'open';
        });
        if (reports.length === 0) {
          repListBox.appendChild(
            el('p', 'text-xs text-text-muted', state.reportFilter === 'open' ? 'No open bug reports.' : 'No bug reports submitted yet.')
          );
        } else {
          var repScroll = el('div', 'space-y-2 max-h-96 overflow-y-auto pr-1');
          reports.forEach(function (r) {
            var rCard = el('div', 'p-2.5 border border-subtle bg-surface-2/60 space-y-1.5 text-xs' + (r.status === 'resolved' ? ' opacity-65' : ''));
            var rHead = el('div', 'flex items-start justify-between gap-2');
            var rMeta = el('div', 'flex flex-wrap items-center gap-1.5 text-[10px] font-mono text-text-muted');
            rMeta.appendChild(
              el('span', 'px-1.5 py-0.5 font-bold uppercase ' + (r.kind === 'feature' ? 'bg-accent/20 text-accent' : 'bg-danger/15 text-danger'), r.kind === 'feature' ? 'idea' : 'bug')
            );
            rMeta.appendChild(
              el('span', 'px-1.5 py-0.5 font-bold uppercase ' + (r.status === 'open' ? 'bg-danger/20 text-danger' : 'bg-success/20 text-success'), r.status)
            );
            if (r.category) {
              rMeta.appendChild(el('span', 'px-1.5 py-0.5 bg-surface border border-subtle text-text-primary font-semibold', r.category));
            }
            rMeta.appendChild(el('span', '', fmtAge(r.createdAt)));
            if (r.platform) rMeta.appendChild(el('span', '', '\\u00b7 ' + r.platform));
            if (typeof r.webCodecs === 'boolean') {
              rMeta.appendChild(el('span', '', '\\u00b7 WebCodecs:' + (r.webCodecs ? 'yes' : 'no')));
            }

            var rBtns = el('div', 'flex items-center gap-1 flex-shrink-0');
            var toggleBtn = el('button', 'raised px-2 py-0.5 text-[10px] font-bold flex items-center gap-1');
            toggleBtn.type = 'button';
            toggleBtn.title = r.status === 'open' ? 'Mark resolved' : 'Reopen';
            toggleBtn.appendChild(svgIcon(r.status === 'open' ? 'check' : 'rotate'));
            toggleBtn.appendChild(document.createTextNode(r.status === 'open' ? ' Resolve' : ' Reopen'));
            toggleBtn.addEventListener('click', function () {
              toggleReport(r);
            });

            var delBtn = el('button', 'raised px-1.5 py-0.5 text-[10px] text-danger');
            delBtn.type = 'button';
            delBtn.title = 'Delete report';
            delBtn.setAttribute('aria-label', 'Delete report');
            delBtn.appendChild(svgIcon('trash'));
            delBtn.addEventListener('click', function () {
              deleteReport(r.id);
            });

            rBtns.appendChild(toggleBtn);
            rBtns.appendChild(delBtn);
            rHead.appendChild(rMeta);
            rHead.appendChild(rBtns);
            rCard.appendChild(rHead);

            rCard.appendChild(el('p', 'text-text-primary whitespace-pre-wrap break-words', r.note));
            if (r.url) {
              rCard.appendChild(renderUrlLine(r.url));
            }
            if (r.errorText) {
              rCard.appendChild(el('p', 'text-[11px] font-mono text-danger break-words', 'Error: ' + r.errorText));
            }
            repScroll.appendChild(rCard);
          });
          repListBox.appendChild(repScroll);
        }
      }

      // Maintenance controls
      var maint = analytics && analytics.maintenance ? analytics.maintenance : { enabled: false, message: '' };
      if (maintToggleBtn) {
        maintToggleBtn.className = 'px-3 py-1.5 text-[10px] font-bold ' + (maint.enabled ? 'raised-sel' : 'raised');
        maintToggleBtn.textContent = maint.enabled ? 'ON \\u2014 Turn Off' : 'OFF \\u2014 Turn On';
      }
      if (maintInput && !state.maintDirty && analytics && analytics.maintenance) {
        maintInput.value = maint.message || '';
      }
    }

    function loadStats() {
      state.loading = true;
      syncLoadingUi();
      return fetch('/api/admin/stats', { cache: 'no-store', credentials: 'same-origin' })
        .then(function (res) {
          if (res.status === 401 || res.status === 403) {
            window.location.reload();
            return null;
          }
          if (!res.ok) return null;
          return res.json();
        })
        .then(function (payload) {
          if (!payload) return;
          state.data = payload;
          render();
        })
        .catch(function () {})
        .finally(function () {
          state.loading = false;
          syncLoadingUi();
        });
    }

    function runAction(body, label) {
      fetch('/api/admin/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body),
      })
        .then(function (res) {
          if (res.status === 401 || res.status === 403) {
            window.location.reload();
            return;
          }
          if (res.ok) {
            flashNote(label);
            state.maintDirty = false;
            loadStats();
          } else {
            flashNote('Action failed.');
          }
        })
        .catch(function () {
          flashNote('Action failed.');
        });
    }

    function toggleReport(r) {
      var next = r.status === 'open' ? 'resolved' : 'open';
      fetch('/api/admin/reports/' + encodeURIComponent(r.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ status: next }),
      })
        .then(function (res) {
          if (res.status === 401 || res.status === 403) {
            window.location.reload();
            return;
          }
          if (res.ok) loadStats();
          else flashNote('Action failed.');
        })
        .catch(function () {
          flashNote('Action failed.');
        });
    }

    function deleteReport(id) {
      fetch('/api/admin/reports/' + encodeURIComponent(id), {
        method: 'DELETE',
        credentials: 'same-origin',
      })
        .then(function (res) {
          if (res.status === 401 || res.status === 403) {
            window.location.reload();
            return;
          }
          if (res.ok) loadStats();
          else flashNote('Action failed.');
        })
        .catch(function () {
          flashNote('Action failed.');
        });
    }

    // Wire static controls
    var actClearBtn = byId('act-clear');
    var maintInput = byId('maint-input');
    var maintToggleBtn = byId('maint-toggle');
    var maintSaveBtn = byId('maint-save');
    var reclaimBtn = byId('act-reclaim-temp');
    var flushBtn = byId('act-flush-cache');

    refreshBtn.addEventListener('click', function () {
      loadStats();
    });

    logoutBtn.addEventListener('click', function () {
      fetch('/api/admin/auth', { method: 'DELETE', credentials: 'same-origin' })
        .catch(function () {})
        .finally(function () {
          window.location.reload();
        });
    });

    var winBtns = document.querySelectorAll('[data-win]');
    for (var i = 0; i < winBtns.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var key = btn.getAttribute('data-win');
          if (key) {
            state.windowKey = key;
            render();
          }
        });
      })(winBtns[i]);
    }

    var actFilterBtns = document.querySelectorAll('[data-act-filter]');
    for (var j = 0; j < actFilterBtns.length; j++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var key = btn.getAttribute('data-act-filter');
          if (key) {
            state.activityFilter = key;
            render();
          }
        });
      })(actFilterBtns[j]);
    }

    if (actClearBtn) {
      actClearBtn.addEventListener('click', function () {
        runAction({ action: 'clear-activity' }, 'Activity log cleared.');
      });
    }

    var repFilterBtns = document.querySelectorAll('[data-rep-filter]');
    for (var k = 0; k < repFilterBtns.length; k++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var key = btn.getAttribute('data-rep-filter');
          if (key) {
            state.reportFilter = key;
            render();
          }
        });
      })(repFilterBtns[k]);
    }

    if (maintInput) {
      maintInput.addEventListener('input', function () {
        state.maintDirty = true;
      });
    }

    if (maintToggleBtn) {
      maintToggleBtn.addEventListener('click', function () {
        var curEnabled = !!(state.data && state.data.analytics && state.data.analytics.maintenance && state.data.analytics.maintenance.enabled);
        var mInp = byId('maint-input');
        var msg = mInp ? mInp.value : '';
        runAction(
          { action: 'maintenance', enabled: !curEnabled, message: msg },
          curEnabled ? 'Maintenance disabled.' : 'Maintenance enabled.'
        );
      });
    }

    if (maintSaveBtn) {
      maintSaveBtn.addEventListener('click', function () {
        var mInp = byId('maint-input');
        var msg = mInp ? mInp.value : '';
        runAction({ action: 'maintenance', message: msg }, 'Message saved.');
      });
    }

    if (reclaimBtn) {
      reclaimBtn.addEventListener('click', function () {
        runAction({ action: 'clear-temp' }, 'Temp files reclaimed.');
      });
    }

    if (flushBtn) {
      flushBtn.addEventListener('click', function () {
        runAction({ action: 'clear-cache' }, 'Info cache cleared.');
      });
    }

    render();
    loadStats();
    setInterval(loadStats, 15000);
  }

  whenHydrated('adm-refresh', init);
})();
`
