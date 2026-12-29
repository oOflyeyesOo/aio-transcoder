'use strict';

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createDecisionLog(maxEntries = 50) {
  const entries = [];
  return {
    push(entry) {
      if (!entry || typeof entry !== 'object') return;
      entries.unshift({
        time: entry.time || new Date().toISOString(),
        itemId: String(entry.itemId || '').slice(0, 32),
        msId: String(entry.msId || '').slice(0, 16),
        client: String(entry.client || '').slice(0, 48),
        policy: String(entry.policy || '').slice(0, 24),
        source: String(entry.source || '').slice(0, 24),
        action: String(entry.action || '').slice(0, 16),
        reason: String(entry.reason || '').slice(0, 80),
        elapsedMs: Number(entry.elapsedMs || 0) || 0,
      });
      if (entries.length > maxEntries) entries.length = maxEntries;
    },
    list() {
      return entries.slice();
    },
    clear() {
      entries.length = 0;
    },
  };
}

function formatUptime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

function renderDashboardHtml(snap) {
  const pct = snap.cacheCapMb > 0 ? Math.min(100, Math.round((snap.cacheMb / snap.cacheCapMb) * 100)) : 0;
  const st = snap.stats || {};
  const fastHits = (st.mediaStreamsHits || 0) + (st.cacheHits || 0);
  const totalProbes = fastHits + (st.ffprobeHits || 0);
  const hitRate = totalProbes > 0 ? `${Math.round((fastHits / totalProbes) * 100)}%` : '—';
  const rows = (snap.jobs || []).length
    ? snap.jobs.map((j) => `<tr><td><code>${escapeHtml(j.key)}</code></td><td>${escapeHtml(j.encoder)}</td><td>${escapeHtml(j.reason || (j.transcodeVideo ? 'Video' : 'Copy'))}</td><td>${escapeHtml(j.speed || '—')}</td><td>${escapeHtml(j.fps ?? '—')}</td><td>${escapeHtml(j.outSeconds)}s</td><td>#${escapeHtml(j.startSegment)}</td><td><button type="button" class="btn-stop" data-kill="${escapeHtml(j.key)}">Stop</button></td></tr>`).join('')
    : '<tr><td colspan="8" class="muted">No active transcode jobs.</td></tr>';
  const dRows = (snap.recentDecisions || []).length
    ? snap.recentDecisions.map((d) => `<tr><td class="muted">${escapeHtml(String(d.time || '').slice(11, 19))}</td><td><code>${escapeHtml(d.msId || d.itemId || '—')}</code></td><td>${escapeHtml(d.client || '—')}</td><td><span class="tag ${d.action === 'rewrite' ? 'tag-tx' : 'tag-ok'}">${escapeHtml(d.action || '?')}</span></td><td>${escapeHtml(d.policy || '—')}</td><td>${escapeHtml(d.source || '—')}</td><td>${escapeHtml(d.elapsedMs)}ms</td><td>${escapeHtml(d.reason || '—')}</td></tr>`).join('')
    : '<tr><td colspan="8" class="muted">No PlaybackInfo decisions yet.</td></tr>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>aio-transcoder</title>
<style>
  :root{color-scheme:dark;--bg:#0b1118;--panel:#121b26;--line:#1f2d3d;--text:#e6edf6;--muted:#8fa2b7;--ok:#10b981;--accent:#60a5fa;--warn:#f59e0b;--danger:#ef4444}
  body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--text);padding:24px}
  .wrap{max-width:1160px;margin:0 auto}
  .top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px;flex-wrap:wrap}
  .actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  h1{font-size:20px;margin:0;display:flex;align-items:center;gap:10px}
  h2{font-size:14px;margin:22px 0 10px;color:var(--muted);text-transform:uppercase;letter-spacing:.05em}
  .pill{font-size:12px;padding:3px 10px;border-radius:999px;background:#0f2a22;color:var(--ok);border:1px solid #1d4d3e}
  .tag{font-size:11px;padding:2px 8px;border-radius:999px;font-weight:600}
  .tag-ok{background:#0f2a22;color:var(--ok);border:1px solid #1d4d3e}
  .tag-tx{background:#2d220e;color:var(--warn);border:1px solid #59411a}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:20px}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px}
  .label{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
  .val{font-size:21px;font-weight:600;margin-top:4px}
  .sub{font-size:11px;color:var(--muted);margin-top:4px}
  .bar{height:6px;background:#1b2836;border-radius:999px;margin-top:8px;overflow:hidden}
  .bar>span{display:block;height:100%;background:var(--accent);width:${pct}%}
  table{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}
  th,td{padding:9px 11px;text-align:left;border-bottom:1px solid var(--line);font-size:13px}
  th{color:var(--muted);font-weight:600;font-size:11px;text-transform:uppercase}
  tr:last-child td{border-bottom:none}
  .muted{color:var(--muted)}
  button{background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:6px 10px;cursor:pointer;font-size:12px}
  button:hover{border-color:var(--accent)}
  .btn-stop{border-color:#5b2226;color:#fca5a5;padding:3px 8px;font-size:11px}
  .btn-stop:hover{background:#2d1417;border-color:var(--danger)}
  code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}
  .table-scroll{overflow-x:auto}
</style></head>
<body><div class="wrap">
  <div class="top">
    <h1>aio-transcoder <span class="pill" id="enc">${escapeHtml(snap.encoderMode)}</span> <span class="muted" style="font-size:13px">v${escapeHtml(snap.version)} · up <span id="uptime">${escapeHtml(formatUptime(snap.uptimeSeconds))}</span></span></h1>
    <div class="actions">
      <button type="button" id="clear-cache">Clear Cache</button>
      <button type="button" id="toggle-refresh">Auto-refresh: ON</button>
    </div>
  </div>
  <div class="grid">
    <div class="card"><div class="label">Active Jobs</div><div class="val" id="jobs">${escapeHtml(snap.activeJobs)} / ${escapeHtml(snap.maxJobs)}</div><div class="sub">HW fallbacks: <span id="hwfb">${escapeHtml(st.hwFallbacks || 0)}</span></div></div>
    <div class="card"><div class="label">Segment Cache</div><div class="val" id="cache">${escapeHtml(snap.cacheMb)} / ${escapeHtml(snap.cacheCapMb)} MB</div><div class="bar"><span id="cache-bar"></span></div></div>
    <div class="card"><div class="label">Probe / VTT Cache</div><div class="val" id="pcache">${escapeHtml(snap.probeCacheSize)} / ${escapeHtml(snap.vttCacheSize)}</div><div class="sub">Fast-path hit: <span id="hitrate">${escapeHtml(hitRate)}</span></div></div>
    <div class="card"><div class="label">Decisions</div><div class="val" id="decisions">${escapeHtml((st.passthroughs || 0) + (st.rewrites || 0))}</div><div class="sub"><span id="pt">${escapeHtml(st.passthroughs || 0)}</span> pass · <span id="rw">${escapeHtml(st.rewrites || 0)}</span> tx</div></div>
    <div class="card"><div class="label">CPU Load (1m)</div><div class="val" id="cpu">${escapeHtml(snap.cpuLoad1m)}</div><div class="sub">DRI: ${escapeHtml(snap.driDevice || 'none')}</div></div>
    <div class="card"><div class="label">Free RAM</div><div class="val" id="mem">${escapeHtml(snap.memFreeMb)} MB</div><div class="sub">Audio norm: ${snap.audioNormalize ? 'ON' : 'OFF'}</div></div>
  </div>
  <h2>Active Jobs</h2>
  <div class="table-scroll"><table>
    <thead><tr><th>Session</th><th>Encoder</th><th>Reason</th><th>Speed</th><th>FPS</th><th>Encoded</th><th>Start Seg</th><th>Action</th></tr></thead>
    <tbody id="job-rows">${rows}</tbody>
  </table></div>
  <h2>Recent PlaybackInfo Decisions</h2>
  <div class="table-scroll"><table>
    <thead><tr><th>Time</th><th>Source ID</th><th>Client</th><th>Action</th><th>Policy</th><th>Metadata</th><th>Probe</th><th>Reason</th></tr></thead>
    <tbody id="decision-rows">${dRows}</tbody>
  </table></div>
</div>
<script>
(() => {
  let on = true;
  const btn = document.getElementById('toggle-refresh');
  const clearBtn = document.getElementById('clear-cache');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fmtUp = (s) => { s = Math.max(0, Math.floor(+s || 0)); const h = Math.floor(s/3600), m = Math.floor((s%3600)/60), r = s%60; return h ? h+'h '+m+'m' : (m ? m+'m '+r+'s' : r+'s'); };
  btn.addEventListener('click', () => { on = !on; btn.textContent = 'Auto-refresh: ' + (on ? 'ON' : 'OFF'); });
  clearBtn.addEventListener('click', async () => {
    clearBtn.disabled = true;
    try { await fetch('/api/cache/clear', { method: 'POST', headers: { 'X-Transcoder-Action': '1' } }); await refresh(); } finally { clearBtn.disabled = false; }
  });
  document.getElementById('job-rows').addEventListener('click', async (e) => {
    const t = e.target.closest('[data-kill]');
    if (!t) return;
    t.disabled = true;
    try { await fetch('/api/jobs/' + encodeURIComponent(t.getAttribute('data-kill')) + '/kill', { method: 'POST', headers: { 'X-Transcoder-Action': '1' } }); await refresh(); } finally { t.disabled = false; }
  });
  async function refresh() {
    try {
      const r = await fetch('/api/status', { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      const st = d.stats || {};
      const fast = (st.mediaStreamsHits || 0) + (st.cacheHits || 0);
      const tot = fast + (st.ffprobeHits || 0);
      document.getElementById('enc').textContent = d.encoderMode;
      document.getElementById('uptime').textContent = fmtUp(d.uptimeSeconds);
      document.getElementById('jobs').textContent = d.activeJobs + ' / ' + d.maxJobs;
      document.getElementById('hwfb').textContent = st.hwFallbacks || 0;
      document.getElementById('cache').textContent = d.cacheMb + ' / ' + d.cacheCapMb + ' MB';
      document.getElementById('cache-bar').style.width = (d.cacheCapMb > 0 ? Math.min(100, Math.round((d.cacheMb / d.cacheCapMb) * 100)) : 0) + '%';
      document.getElementById('pcache').textContent = d.probeCacheSize + ' / ' + d.vttCacheSize;
      document.getElementById('hitrate').textContent = tot > 0 ? Math.round((fast / tot) * 100) + '%' : '—';
      document.getElementById('decisions').textContent = (st.passthroughs || 0) + (st.rewrites || 0);
      document.getElementById('pt').textContent = st.passthroughs || 0;
      document.getElementById('rw').textContent = st.rewrites || 0;
      document.getElementById('cpu').textContent = d.cpuLoad1m;
      document.getElementById('mem').textContent = d.memFreeMb + ' MB';
      const body = document.getElementById('job-rows');
      body.innerHTML = (d.jobs && d.jobs.length)
        ? d.jobs.map((j) => '<tr><td><code>' + esc(j.key) + '</code></td><td>' + esc(j.encoder) + '</td><td>' + esc(j.reason || (j.transcodeVideo ? 'Video' : 'Copy')) + '</td><td>' + esc(j.speed || '—') + '</td><td>' + esc(j.fps ?? '—') + '</td><td>' + esc(j.outSeconds) + 's</td><td>#' + esc(j.startSegment) + '</td><td><button type="button" class="btn-stop" data-kill="' + esc(j.key) + '">Stop</button></td></tr>').join('')
        : '<tr><td colspan="8" class="muted">No active transcode jobs.</td></tr>';
      const dBody = document.getElementById('decision-rows');
      dBody.innerHTML = (d.recentDecisions && d.recentDecisions.length)
        ? d.recentDecisions.map((x) => '<tr><td class="muted">' + esc(String(x.time || '').slice(11, 19)) + '</td><td><code>' + esc(x.msId || x.itemId || '—') + '</code></td><td>' + esc(x.client || '—') + '</td><td><span class="tag ' + (x.action === 'rewrite' ? 'tag-tx' : 'tag-ok') + '">' + esc(x.action || '?') + '</span></td><td>' + esc(x.policy || '—') + '</td><td>' + esc(x.source || '—') + '</td><td>' + esc(x.elapsedMs) + 'ms</td><td>' + esc(x.reason || '—') + '</td></tr>').join('')
        : '<tr><td colspan="8" class="muted">No PlaybackInfo decisions yet.</td></tr>';
    } catch (_) {}
  }
  setInterval(() => { if (on) refresh(); }, 2000);
})();
</script></body></html>`;
}

module.exports = {
  createDecisionLog,
  escapeHtml,
  formatUptime,
  renderDashboardHtml,
};
