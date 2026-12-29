'use strict';

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns').promises;
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { URL } = require('node:url');

const { detectEncoderMode } = require('./gpu_probe');
const {
  SEGMENT_DURATION,
  analyzePlaybackInfoMediaStreams,
  analyzeStreams,
  buildFfmpegArgs,
  buildMasterPlaylist,
  buildTranscodeReason,
  buildVodPlaylist,
  createProgressParser,
  evaluateDeviceProfile,
  extractClientName,
  makeSessionKey,
  normalizeLangList,
  parseJellyfinRoutePrefix,
  rewritePlaybackInfoForBrowser,
  sanitizeId,
  signStreamToken,
  verifyStreamToken,
} = require('./codec_policy');

const SERVICE_VERSION = '1.7.0';
const PORT = Number(process.env.PORT || 3001);
const UPSTREAM_URL = new URL(process.env.UPSTREAM_URL || 'http://aiostreams:3000');
const UPSTREAM_IS_HTTPS = UPSTREAM_URL.protocol === 'https:';
const UPSTREAM_TRANSPORT = UPSTREAM_IS_HTTPS ? https : http;
const UPSTREAM_AGENT = new UPSTREAM_TRANSPORT.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 30000 });
const AIOMETADATA_RAW = String(process.env.AIOMETADATA_URL || '').trim();
let AIOMETADATA_URL = null;
try {
  if (AIOMETADATA_RAW) AIOMETADATA_URL = new URL(AIOMETADATA_RAW);
} catch (_) {
  console.warn('[aio-transcoder] Ignoring invalid AIOMETADATA_URL');
}
const AIOMETADATA_TRANSPORT = AIOMETADATA_URL?.protocol === 'https:' ? https : http;
const AIOMETADATA_AGENT = AIOMETADATA_URL
  ? new AIOMETADATA_TRANSPORT.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 30000 })
  : null;
const IMAGE_PROXY_ENABLED = String(process.env.TRANSCODER_PROXY_IMAGES || 'true').toLowerCase() !== 'false';
const IMAGE_PROXY_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_PROXY_TIMEOUT_MS = 10000;
const JSON_REWRITE_MAX_BYTES = 4 * 1024 * 1024;
const CACHE_ROOT = process.env.TRANSCODER_CACHE_DIR || path.join(os.tmpdir(), 'transcode-cache');
const MAX_JOBS = Math.max(1, Number(process.env.TRANSCODER_MAX_JOBS || 2));
const IDLE_MS = Math.max(15000, Number(process.env.TRANSCODER_IDLE_SECONDS || 60) * 1000);
const SEG_TIMEOUT_MS = Math.min(120000, Math.max(5000, Number(process.env.TRANSCODER_SEG_TIMEOUT_MS || 30000)));
const CACHE_CAP_BYTES = Math.max(256, Number(process.env.TRANSCODER_CACHE_MB || 1536)) * 1024 * 1024;
const PREFERRED_LANGS = normalizeLangList(process.env.TRANSCODER_PREFERRED_LANG || 'eng,en');
const MAX_BITRATE = process.env.TRANSCODER_MAX_BITRATE || '';
const MAX_HEIGHT = Number(process.env.TRANSCODER_MAX_HEIGHT || 0) || 0;
const STREMIO_WEB_ENABLED = String(process.env.TRANSCODER_STREMIO_WEB || 'false').toLowerCase() === 'true';
const SIGNING_SECRET = process.env.TRANSCODER_SECRET || process.env.SECRET_KEY || '';
const PROBE_CACHE_TTL_MS = 15 * 60 * 1000;
const VTT_CACHE_TTL_MS = 15 * 60 * 1000;
const VTT_CACHE_MAX_ENTRIES = 64;
const VTT_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const ENCODER_MODE = detectEncoderMode(process.env.TRANSCODER_HWACCEL || 'auto');

fs.mkdirSync(CACHE_ROOT, { recursive: true });

// sessionKey -> session state
const sessions = new Map();
// probeCacheKey -> { analysis, expiresAt }
const probeCache = new Map();
// vttCacheKey -> { body, expiresAt }
const vttCache = new Map();
// In-flight request deduplication maps
const inflightProbes = new Map();
const inflightVtt = new Map();

function cleanupOrphanCacheDirs() {
  try {
    for (const entry of fs.readdirSync(CACHE_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (sessions.has(entry.name)) continue;
      fs.rmSync(path.join(CACHE_ROOT, entry.name), { recursive: true, force: true });
    }
  } catch (_) {}
}

function getCachedVtt(cacheKey) {
  const hit = vttCache.get(cacheKey);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    vttCache.delete(cacheKey);
    return null;
  }
  return hit.body;
}

function setCachedVtt(cacheKey, body) {
  if (!body || Buffer.byteLength(body, 'utf8') > VTT_CACHE_MAX_BYTES) return;
  if (vttCache.size >= VTT_CACHE_MAX_ENTRIES) {
    const firstKey = vttCache.keys().next().value;
    if (firstKey) vttCache.delete(firstKey);
  }
  vttCache.set(cacheKey, { body, expiresAt: Date.now() + VTT_CACHE_TTL_MS });
}

function redactSensitiveText(text) {
  return String(text || '')
    .replace(/-headers\s+[\s\S]*?(?=\s+https?:\/\/|$)/gi, '-headers [REDACTED]')
    .replace(/(\bToken=)"[^"]*"/gi, '$1"[REDACTED]"')
    .replace(/(\bToken=)[^,\s]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:api_key|apikey|token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/(authorization|x-emby-authorization|x-emby-token|x-mediabrowser-token|cookie):\s*[^\r\n]+/gi, '$1: [REDACTED]')
    .replace(/(Bearer\s+)\S+/gi, '$1[REDACTED]');
}

function formatAuthHeadersForFfmpeg(authHeaders = {}) {
  return Object.entries(authHeaders)
    .filter(([k, v]) => /^(authorization|x-emby-authorization|x-emby-token|x-mediabrowser-token|cookie)$/i.test(k) && typeof v === 'string')
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n');
}

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderDashboardHtml(snap) {
  const pct = snap.cacheCapMb > 0 ? Math.min(100, Math.round((snap.cacheMb / snap.cacheCapMb) * 100)) : 0;
  const rows = (snap.jobs || []).length
    ? snap.jobs.map((j) => `<tr><td><code>${escapeHtml(j.key)}</code></td><td>${escapeHtml(j.encoder)}</td><td>${escapeHtml(j.reason || (j.transcodeVideo ? 'Video' : 'Copy'))}</td><td>${escapeHtml(j.speed || '—')}</td><td>${escapeHtml(j.fps ?? '—')}</td><td>${escapeHtml(j.outSeconds)}s</td><td>#${escapeHtml(j.startSegment)}</td></tr>`).join('')
    : '<tr><td colspan="7" class="muted">No active transcode jobs.</td></tr>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>aio-transcoder</title>
<style>
  :root{color-scheme:dark;--bg:#0b1118;--panel:#121b26;--line:#1f2d3d;--text:#e6edf6;--muted:#8fa2b7;--ok:#10b981;--accent:#60a5fa}
  body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--text);padding:24px}
  .wrap{max-width:1040px;margin:0 auto}
  .top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px;flex-wrap:wrap}
  h1{font-size:20px;margin:0;display:flex;align-items:center;gap:10px}
  .pill{font-size:12px;padding:3px 10px;border-radius:999px;background:#0f2a22;color:var(--ok);border:1px solid #1d4d3e}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:20px}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px}
  .label{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
  .val{font-size:22px;font-weight:600;margin-top:4px}
  .bar{height:6px;background:#1b2836;border-radius:999px;margin-top:8px;overflow:hidden}
  .bar>span{display:block;height:100%;background:var(--accent);width:${pct}%}
  table{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}
  th,td{padding:10px 12px;text-align:left;border-bottom:1px solid var(--line);font-size:13px}
  th{color:var(--muted);font-weight:600;font-size:11px;text-transform:uppercase}
  tr:last-child td{border-bottom:none}
  .muted{color:var(--muted)}
  button{background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:6px 10px;cursor:pointer;font-size:12px}
</style></head>
<body><div class="wrap">
  <div class="top">
    <h1>aio-transcoder <span class="pill" id="enc">${escapeHtml(snap.encoderMode)}</span> <span class="muted" style="font-size:13px">v${escapeHtml(snap.version)}</span></h1>
    <button type="button" id="toggle-refresh">Auto-refresh: ON</button>
  </div>
  <div class="grid">
    <div class="card"><div class="label">Active Jobs</div><div class="val" id="jobs">${escapeHtml(snap.activeJobs)} / ${escapeHtml(snap.maxJobs)}</div></div>
    <div class="card"><div class="label">Segment Cache</div><div class="val" id="cache">${escapeHtml(snap.cacheMb)} / ${escapeHtml(snap.cacheCapMb)} MB</div><div class="bar"><span id="cache-bar"></span></div></div>
    <div class="card"><div class="label">Probe / VTT Cache</div><div class="val" id="pcache">${escapeHtml(snap.probeCacheSize)} / ${escapeHtml(snap.vttCacheSize)}</div></div>
    <div class="card"><div class="label">CPU Load (1m)</div><div class="val" id="cpu">${escapeHtml(snap.cpuLoad1m)}</div></div>
    <div class="card"><div class="label">Free RAM</div><div class="val" id="mem">${escapeHtml(snap.memFreeMb)} MB</div></div>
  </div>
  <table>
    <thead><tr><th>Session</th><th>Encoder</th><th>Reason</th><th>Speed</th><th>FPS</th><th>Encoded</th><th>Start Seg</th></tr></thead>
    <tbody id="job-rows">${rows}</tbody>
  </table>
</div>
<script>
(() => {
  let on = true;
  const btn = document.getElementById('toggle-refresh');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  btn.addEventListener('click', () => { on = !on; btn.textContent = 'Auto-refresh: ' + (on ? 'ON' : 'OFF'); });
  setInterval(async () => {
    if (!on) return;
    try {
      const r = await fetch('/api/status', { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      document.getElementById('enc').textContent = d.encoderMode;
      document.getElementById('jobs').textContent = d.activeJobs + ' / ' + d.maxJobs;
      document.getElementById('cache').textContent = d.cacheMb + ' / ' + d.cacheCapMb + ' MB';
      document.getElementById('cache-bar').style.width = (d.cacheCapMb > 0 ? Math.min(100, Math.round((d.cacheMb / d.cacheCapMb) * 100)) : 0) + '%';
      document.getElementById('pcache').textContent = d.probeCacheSize + ' / ' + d.vttCacheSize;
      document.getElementById('cpu').textContent = d.cpuLoad1m;
      document.getElementById('mem').textContent = d.memFreeMb + ' MB';
      const body = document.getElementById('job-rows');
      if (!d.jobs || !d.jobs.length) {
        body.innerHTML = '<tr><td colspan="7" class="muted">No active transcode jobs.</td></tr>';
      } else {
        body.innerHTML = d.jobs.map((j) => '<tr><td><code>' + esc(j.key) + '</code></td><td>' + esc(j.encoder) + '</td><td>' + esc(j.reason || (j.transcodeVideo ? 'Video' : 'Copy')) + '</td><td>' + esc(j.speed || '—') + '</td><td>' + esc(j.fps ?? '—') + '</td><td>' + esc(j.outSeconds) + 's</td><td>#' + esc(j.startSegment) + '</td></tr>').join('');
      }
    } catch (_) {}
  }, 2000);
})();
</script></body></html>`;
}

function getCachedProbe(cacheKey) {
  const hit = probeCache.get(cacheKey);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    probeCache.delete(cacheKey);
    return null;
  }
  return hit.analysis;
}

function setCachedProbe(cacheKey, analysis) {
  if (!analysis) return;
  if (probeCache.size >= 256) {
    const firstKey = probeCache.keys().next().value;
    if (firstKey) probeCache.delete(firstKey);
  }
  probeCache.set(cacheKey, { analysis, expiresAt: Date.now() + PROBE_CACHE_TTL_MS });
}

function stopProc(session) {
  try {
    if (session?.proc && !session.proc.killed) session.proc.kill('SIGKILL');
  } catch (_) {}
}

function cleanupSession(key) {
  const s = sessions.get(key);
  if (!s) return;
  sessions.delete(key);
  stopProc(s);
  try {
    fs.rmSync(s.dir, { recursive: true, force: true });
  } catch (_) {}
}

function cacheStats() {
  let totalBytes = 0;
  const entries = [];
  for (const s of sessions.values()) {
    let names;
    try {
      names = fs.readdirSync(s.dir);
    } catch (_) {
      continue;
    }
    for (const name of names) {
      if (!/^seg_\d{5}\.ts$/.test(name)) continue;
      const full = path.join(s.dir, name);
      try {
        const st = fs.statSync(full);
        totalBytes += st.size;
        entries.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      } catch (_) {}
    }
  }
  return { totalBytes, entries };
}

function pruneCacheIfNeeded() {
  try {
    const stats = cacheStats();
    let totalBytes = stats.totalBytes;
    if (totalBytes <= CACHE_CAP_BYTES) return;
    stats.entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of entriesOrEmpty(stats.entries)) {
      if (totalBytes <= CACHE_CAP_BYTES * 0.8) break;
      try {
        fs.unlinkSync(e.full);
        totalBytes -= e.size;
      } catch (_) {}
    }
  } catch (_) {}
}

function entriesOrEmpty(list) {
  return Array.isArray(list) ? list : [];
}

setInterval(() => {
  const now = Date.now();
  for (const [key, s] of sessions.entries()) {
    if (now - s.lastAccess > IDLE_MS) cleanupSession(key);
  }
  pruneCacheIfNeeded();
}, 15000).unref();

function evictOldestIfNeeded() {
  while (sessions.size >= MAX_JOBS) {
    let oldestKey = null;
    let oldestTime = Infinity;
    for (const [k, s] of sessions.entries()) {
      if (s.lastAccess < oldestTime) {
        oldestTime = s.lastAccess;
        oldestKey = k;
      }
    }
    if (oldestKey) cleanupSession(oldestKey);
    else break;
  }
}

function probeUpstreamStream(streamUrl, authHeaders = {}, policyOpts = {}, cacheKey = '') {
  if (cacheKey) {
    const cached = getCachedProbe(cacheKey);
    if (cached) return Promise.resolve(cached);
    const pending = inflightProbes.get(cacheKey);
    if (pending) return pending;
  }
  const promise = new Promise((resolve) => {
    const headerLines = formatAuthHeadersForFfmpeg(authHeaders);
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      '-analyzeduration', '1500000',
      '-probesize', '1500000',
    ];
    if (headerLines) args.push('-headers', `${headerLines}\r\n`);
    args.push(streamUrl);
    execFile('ffprobe', args, { timeout: 5000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) {
        const reason = err ? (err.killed ? 'timeout' : (err.signal || err.code || 'error')) : 'empty output';
        console.warn(`[transcoder] ffprobe failed for ${redactSensitiveText(streamUrl)}: ${reason}`);
        return resolve(null);
      }
      try {
        const analysis = analyzeStreams(JSON.parse(stdout), { preferredLangs: PREFERRED_LANGS, ...policyOpts });
        if (cacheKey) setCachedProbe(cacheKey, analysis);
        resolve(analysis);
      } catch (_) {
        resolve(null);
      }
    });
  }).finally(() => {
    if (cacheKey) inflightProbes.delete(cacheKey);
  });
  if (cacheKey) inflightProbes.set(cacheKey, promise);
  return promise;
}

function waitForFile(filePath, timeoutMs = SEG_TIMEOUT_MS, isAborted = null) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const check = () => {
      fs.stat(filePath, (err, st) => {
        if (!err && st && st.size > 0) return resolve(true);
        if (typeof isAborted === 'function' && isAborted()) return resolve(false);
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(check, 50);
      });
    };
    check();
  });
}

function spawnFfmpegForSession(session, startSegment, forceCpu = false) {
  stopProc(session);
  const startSeconds = Math.max(0, startSegment * SEGMENT_DURATION);
  const encoderMode = forceCpu ? 'libx264' : session.encoderMode;
  const args = buildFfmpegArgs({
    inputUrl: session.inputUrl,
    authHeaderLines: session.authHeaderLines || '',
    startSeconds,
    startNumber: startSegment,
    audioStreamIndex: session.audioIndex,
    burnSubIndex: session.burnSubIndex,
    transcodeVideo: session.transcodeVideo,
    transcodeAudio: session.transcodeAudio,
    videoCodec: session.videoCodec || '',
    audioCodec: session.audioCodec || 'aac',
    audioChannels: session.audioChannels || 2,
    encoderMode,
    hdr: session.hdr,
    maxBitrate: session.maxBitrate || MAX_BITRATE,
    maxHeight: session.maxHeight || MAX_HEIGHT,
    outputDir: session.dir,
  });
  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const parser = createProgressParser(session.progress);
  proc.stdout?.on('data', (chunk) => {
    session.progress = parser.push(chunk);
  });
  proc.stderr?.on('data', (chunk) => {
    const msg = String(chunk).trim();
    if (msg) console.error(`[transcoder:${session.key}] ${msg}`);
  });
  proc.on('exit', (code) => {
    if (session.proc !== proc) return;
    session.progress = parser.flush();
    session.exited = true;
    const segFile = path.join(session.dir, `seg_${String(startSegment).padStart(5, '0')}.ts`);
    if (code && code !== 0 && encoderMode !== 'libx264' && !fs.existsSync(segFile) && !session.fellBackToCpu) {
      console.warn(`[transcoder:${session.key}] Hardware encoder '${encoderMode}' failed (code=${code}); falling back to libx264`);
      session.fellBackToCpu = true;
      session.encoderMode = 'libx264';
      spawnFfmpegForSession(session, startSegment, true);
      return;
    }
    session.fatalExit = Boolean(code && code !== 0 && !fs.existsSync(segFile));
  });
  session.proc = proc;
  session.startSegment = startSegment;
  session.lastSpawnMs = Date.now();
  session.exited = false;
  session.fatalExit = false;
}

function ensureTranscodeSession({
  key,
  inputUrl,
  authHeaders = {},
  transcodeVideo,
  transcodeAudio,
  videoCodec = '',
  sourceAudioCodec = '',
  audioCodec = 'aac',
  audioChannels = 2,
  audioIndex = null,
  burnSubIndex = null,
  hdr = false,
  maxBitrate = '',
  maxHeight = 0,
  requestedSegment = 0,
}) {
  const authHeaderLines = formatAuthHeadersForFfmpeg(authHeaders);
  let session = sessions.get(key);
  if (session) {
    session.lastAccess = Date.now();
    if (authHeaderLines) session.authHeaderLines = authHeaderLines;
    const segFile = path.join(session.dir, `seg_${String(requestedSegment).padStart(5, '0')}.ts`);
    if (!fs.existsSync(segFile)) {
      const ahead = requestedSegment - session.startSegment;
      const sinceLastSpawn = Date.now() - (session.lastSpawnMs || 0);
      if ((ahead < 0 || ahead > 8 || session.exited) && sinceLastSpawn > 350) {
        spawnFfmpegForSession(session, requestedSegment);
      }
    }
    return session;
  }
  evictOldestIfNeeded();
  const dir = path.join(CACHE_ROOT, key);
  fs.mkdirSync(dir, { recursive: true });
  session = {
    key,
    proc: null,
    dir,
    lastAccess: Date.now(),
    lastSpawnMs: 0,
    transcodeVideo,
    transcodeAudio,
    videoCodec,
    sourceAudioCodec,
    reason: buildTranscodeReason({
      videoCodec,
      audioCodec: sourceAudioCodec,
      transcodeVideo,
      transcodeAudio,
      audioTarget: audioCodec,
      audioChannels,
      hdr,
      burnSubIndex,
    }),
    audioCodec,
    audioChannels,
    audioIndex,
    burnSubIndex,
    hdr,
    maxBitrate,
    maxHeight,
    encoderMode: ENCODER_MODE,
    fellBackToCpu: false,
    progress: {},
    inputUrl,
    authHeaderLines,
    startSegment: requestedSegment,
    exited: false,
    fatalExit: false,
  };
  sessions.set(key, session);
  spawnFfmpegForSession(session, requestedSegment);
  return session;
}

function isPrivateOrLocalIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;
  if (ip === '::1' || ip === '::' || ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true;
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const parts = v4.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return !net.isIPv6(ip);
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function isAllowedImageRedirectTarget(targetUrl) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (AIOMETADATA_URL && parsed.origin === AIOMETADATA_URL.origin) return true;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (net.isIP(host)) return !isPrivateOrLocalIp(host);
  try {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    return records.length > 0 && records.every((r) => !isPrivateOrLocalIp(r.address));
  } catch (_) {
    return false;
  }
}

function buildPosterOrigin(req) {
  const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!hostHeader || !/^[A-Za-z0-9.:[\]-]+$/.test(hostHeader)) return '';
  const protoRaw = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const proto = protoRaw === 'https' || protoRaw === 'http' ? protoRaw : (req.socket?.encrypted ? 'https' : 'http');
  return `${proto}://${hostHeader}`;
}

function rewritePosterUrlsInJson(rawText, req) {
  if (!AIOMETADATA_URL || !rawText) return rawText;
  const metaPort = AIOMETADATA_URL.port || (AIOMETADATA_URL.protocol === 'https:' ? '443' : '80');
  const origin = buildPosterOrigin(req);
  const replacement = origin ? `${origin}/poster/` : '/poster/';
  const posterRe = new RegExp(
    `https?:\\/\\/(?:localhost|127\\.0\\.0\\.1|aiometadata|10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|192\\.168\\.\\d{1,3}\\.\\d{1,3}|172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}):${metaPort}\\/poster\\/`,
    'gi'
  );
  return rawText.replace(posterRe, replacement);
}

function proxyToAiometadata(req, res, targetPath) {
  if (!AIOMETADATA_URL || !AIOMETADATA_AGENT) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'AIOMetadata proxy is not configured' }));
  }
  const options = {
    hostname: AIOMETADATA_URL.hostname,
    port: AIOMETADATA_URL.port || (AIOMETADATA_URL.protocol === 'https:' ? 443 : 80),
    path: targetPath,
    method: req.method,
    agent: AIOMETADATA_AGENT,
    headers: {
      ...req.headers,
      host: `${AIOMETADATA_URL.hostname}:${AIOMETADATA_URL.port || (AIOMETADATA_URL.protocol === 'https:' ? 443 : 80)}`,
    },
  };
  const upstreamReq = AIOMETADATA_TRANSPORT.request(options, (upstreamRes) => {
    const headers = { ...upstreamRes.headers };
    const ct = String(headers['content-type'] || '').toLowerCase();
    if (ct.startsWith('image/') || targetPath.startsWith('/poster/')) {
      headers['access-control-allow-origin'] = '*';
    }
    res.writeHead(upstreamRes.statusCode || 502, headers);
    upstreamRes.pipe(res);
  });
  upstreamReq.on('error', (err) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Upstream aiometadata unreachable', detail: redactSensitiveText(err.message) }));
  });
  const abortUpstream = () => {
    if (!res.writableEnded) upstreamReq.destroy();
  };
  req.on('aborted', abortUpstream);
  res.on('close', abortUpstream);
  req.pipe(upstreamReq);
}

async function fetchExternalImageSafe(initialUrl, maxRedirects = 3) {
  let current = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const allowed = await isAllowedImageRedirectTarget(current);
    if (!allowed) return null;
    const parsed = new URL(current);
    const transport = parsed.protocol === 'https:' ? https : http;
    const outcome = await new Promise((resolve) => {
      const req = transport.request(
        {
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method: 'GET',
          timeout: IMAGE_PROXY_TIMEOUT_MS,
          headers: { 'User-Agent': 'aio-transcoder/image-proxy', Accept: 'image/*,*/*;q=0.8' },
        },
        (res) => {
          const code = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
            res.resume();
            return resolve({ redirect: new URL(res.headers.location, current).toString() });
          }
          const ct = String(res.headers['content-type'] || '').toLowerCase();
          if (code !== 200 || !ct.startsWith('image/')) {
            res.resume();
            return resolve({ fail: true });
          }
          const len = Number(res.headers['content-length'] || 0);
          if (len > IMAGE_PROXY_MAX_BYTES) {
            res.resume();
            return resolve({ fail: true });
          }
          const chunks = [];
          let total = 0;
          res.on('data', (c) => {
            total += c.length;
            if (total > IMAGE_PROXY_MAX_BYTES) {
              req.destroy();
              return resolve({ fail: true });
            }
            chunks.push(c);
          });
          res.on('end', () => resolve({
            status: 200,
            headers: {
              'content-type': res.headers['content-type'],
              'cache-control': res.headers['cache-control'] || 'public, max-age=86400',
              'access-control-allow-origin': '*',
            },
            body: Buffer.concat(chunks),
          }));
        }
      );
      req.on('timeout', () => { req.destroy(); resolve({ fail: true }); });
      req.on('error', () => resolve({ fail: true }));
      req.end();
    });
    if (outcome.redirect) {
      current = outcome.redirect;
      continue;
    }
    return outcome.status === 200 ? outcome : null;
  }
  return null;
}

function proxyRequest(req, res) {
  const isGetImage = IMAGE_PROXY_ENABLED && req.method === 'GET' && /\/Items\/[^/]+\/Images\//i.test(req.url || '');
  const isRewriteJson = Boolean(AIOMETADATA_URL) && req.method === 'GET' && /^\/jellyfin\//i.test(req.url || '') && !/\/stream(\?|$)/i.test(req.url || '');
  const reqHeaders = {
    ...req.headers,
    host: req.headers.host || `${UPSTREAM_URL.hostname}:${UPSTREAM_URL.port || (UPSTREAM_IS_HTTPS ? 443 : 80)}`,
  };
  if (isRewriteJson) reqHeaders['accept-encoding'] = 'identity';

  const options = {
    hostname: UPSTREAM_URL.hostname,
    port: UPSTREAM_URL.port || (UPSTREAM_IS_HTTPS ? 443 : 80),
    path: req.url,
    method: req.method,
    agent: UPSTREAM_AGENT,
    headers: reqHeaders,
  };
  const upstreamReq = UPSTREAM_TRANSPORT.request(options, (upstreamRes) => {
    const code = upstreamRes.statusCode || 502;
    if (isGetImage && [301, 302, 303, 307, 308].includes(code) && upstreamRes.headers.location) {
      const targetLoc = new URL(upstreamRes.headers.location, UPSTREAM_URL).toString();
      upstreamRes.resume();
      fetchExternalImageSafe(targetLoc).then((img) => {
        if (res.writableEnded) return;
        if (img) {
          res.writeHead(200, { ...img.headers, 'content-length': img.body.length });
          res.end(img.body);
          return;
        }
        res.writeHead(code, upstreamRes.headers);
        res.end();
      });
      return;
    }

    const ct = String(upstreamRes.headers['content-type'] || '').toLowerCase();
    const ce = String(upstreamRes.headers['content-encoding'] || '').toLowerCase();
    if (isRewriteJson && code === 200 && ct.includes('application/json') && (!ce || ce === 'identity')) {
      const chunks = [];
      let total = 0;
      let overflow = false;
      const onData = (c) => {
        total += c.length;
        if (total > JSON_REWRITE_MAX_BYTES) {
          overflow = true;
          upstreamRes.removeListener('data', onData);
          const headers = { ...upstreamRes.headers };
          res.writeHead(code, headers);
          for (const prev of chunks) res.write(prev);
          chunks.length = 0;
          res.write(c);
          upstreamRes.pipe(res);
          return;
        }
        chunks.push(c);
      };
      upstreamRes.on('data', onData);
      upstreamRes.on('end', () => {
        if (overflow || res.writableEnded) return;
        const origText = Buffer.concat(chunks).toString('utf8');
        const nextText = rewritePosterUrlsInJson(origText, req);
        const out = Buffer.from(nextText, 'utf8');
        const headers = { ...upstreamRes.headers };
        delete headers['content-length'];
        delete headers['transfer-encoding'];
        headers['content-length'] = out.length;
        res.writeHead(code, headers);
        res.end(out);
      });
      return;
    }

    res.writeHead(code, upstreamRes.headers);
    upstreamRes.pipe(res);
  });
  upstreamReq.on('error', (err) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Upstream aiostreams unreachable', detail: redactSensitiveText(err.message) }));
  });
  const abortUpstream = () => {
    if (!res.writableEnded) upstreamReq.destroy();
  };
  req.on('aborted', abortUpstream);
  res.on('close', abortUpstream);
  req.pipe(upstreamReq);
}

async function handlePlaybackInfo(req, res, parsedUrl, itemId, routePrefix = '/jellyfin') {
  const bodyChunks = [];
  for await (const chunk of req) bodyChunks.push(chunk);
  const bodyBuf = Buffer.concat(bodyChunks);

  let deviceProfile = null;
  let bodyJson = null;
  try {
    if (bodyBuf.length) {
      bodyJson = JSON.parse(bodyBuf.toString('utf8'));
      deviceProfile = bodyJson?.DeviceProfile || null;
    }
  } catch (_) {}

  const rawReqAudio = parsedUrl.searchParams.get('AudioStreamIndex') ?? bodyJson?.AudioStreamIndex;
  const rawReqSub = parsedUrl.searchParams.get('SubtitleStreamIndex') ?? bodyJson?.SubtitleStreamIndex;
  const rawReqMsId = parsedUrl.searchParams.get('MediaSourceId') ?? bodyJson?.MediaSourceId;
  const requestedMsId = rawReqMsId ? sanitizeId(String(rawReqMsId)) : null;
  const requestedAudioIndex = rawReqAudio !== null && rawReqAudio !== undefined && /^\d+$/.test(String(rawReqAudio)) ? Number(rawReqAudio) : null;
  const requestedSubtitleIndex = rawReqSub !== null && rawReqSub !== undefined && /^\d+$/.test(String(rawReqSub)) ? Number(rawReqSub) : null;

  const options = {
    hostname: UPSTREAM_URL.hostname,
    port: UPSTREAM_URL.port || (UPSTREAM_IS_HTTPS ? 443 : 80),
    path: req.url,
    method: req.method,
    agent: UPSTREAM_AGENT,
    headers: {
      ...req.headers,
      host: req.headers.host || `${UPSTREAM_URL.hostname}:${UPSTREAM_URL.port || (UPSTREAM_IS_HTTPS ? 443 : 80)}`,
      'accept-encoding': 'identity',
      'content-length': Buffer.byteLength(bodyBuf),
    },
  };

  const upstreamReq = UPSTREAM_TRANSPORT.request(options, (upstreamRes) => {
    const chunks = [];
    upstreamRes.on('data', (c) => chunks.push(c));
    upstreamRes.on('end', async () => {
      const raw = Buffer.concat(chunks);
      const isJson = String(upstreamRes.headers['content-type'] || '').includes('application/json');
      const ua = req.headers['user-agent'];
      const authHeader = req.headers.authorization || req.headers['x-emby-authorization'] || '';
      const clientName = extractClientName(authHeader);
      const cleanPrefix = String(routePrefix || '/jellyfin').replace(/\/+$/, '');
      const policy = evaluateDeviceProfile(deviceProfile, ua, authHeader);
      if (upstreamRes.statusCode !== 200 || !isJson || policy.passthrough) {
        if (upstreamRes.statusCode === 200 && isJson && policy.passthrough && policy.source === 'local-decoder') {
          console.log(`[transcoder] PlaybackInfo passthrough item=${itemId} prefix=${cleanPrefix} policy=${policy.source} client="${clientName || '?'}"`);
        }
        res.writeHead(upstreamRes.statusCode || 200, upstreamRes.headers);
        res.end(raw);
        return;
      }
      let payload;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch (_) {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        res.end(raw);
        return;
      }

      const msList = Array.isArray(payload?.MediaSources) ? payload.MediaSources : [];
      const firstMs = (requestedMsId && msList.find((m) => sanitizeId(String(m?.Id || '')) === requestedMsId)) || msList[0] || null;
      const msId = sanitizeId(String(firstMs?.Id || itemId));
      if (!firstMs || !msId) {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        res.end(raw);
        return;
      }

      const apiKey = parsedUrl.searchParams.get('api_key') || parsedUrl.searchParams.get('ApiKey') || '';
      const keyQs = apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : '';
      const probeUrl = `${UPSTREAM_URL.origin}${cleanPrefix}/Videos/${encodeURIComponent(itemId)}/stream?MediaSourceId=${encodeURIComponent(msId)}&Static=true${keyQs}`;
      const policyKey = `${policy.source}_${policy.allowHevc ? 1 : 0}_${policy.audioTarget}_${policy.maxHeight || 0}`;
      const cacheKey = `${cleanPrefix}:${itemId}:${msId}:${policyKey}`;
      const t0 = Date.now();
      const shortUa = String(ua || '').replace(/\s+/g, ' ').slice(0, 60);
      const shortMs = msId.slice(0, 16);

      // Fast path: reuse cache or AIOStreams MediaStreams metadata before spawning ffprobe.
      let analysis = getCachedProbe(cacheKey);
      let analysisSource = analysis ? 'cache' : '';
      if (!analysis) {
        const fromMeta = analyzePlaybackInfoMediaStreams(firstMs, { preferredLangs: PREFERRED_LANGS, ...policy });
        if (fromMeta && fromMeta.videoCodec && fromMeta.audioCodec) {
          analysis = fromMeta;
          analysisSource = 'mediaStreams';
          setCachedProbe(cacheKey, analysis);
        } else {
          analysis = await probeUpstreamStream(probeUrl, req.headers, policy, cacheKey);
          analysisSource = analysis ? 'ffprobe' : 'none';
          if (!analysis && fromMeta) {
            analysis = fromMeta;
            analysisSource = 'mediaStreams-partial';
          }
        }
      }
      const elapsedMs = Date.now() - t0;

      if (!analysis || (!analysis.transcodeVideo && !analysis.transcodeAudio)) {
        console.log(`[transcoder] PlaybackInfo passthrough item=${itemId} ms=${shortMs} prefix=${cleanPrefix} policy=${policy.source} source=${analysisSource} t=${elapsedMs}ms video=${analysis?.videoCodec || '?'} audio=${analysis?.audioCodec || '?'} client="${clientName || '?'}" ua="${shortUa}"`);
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        res.end(raw);
        return;
      }

      console.log(`[transcoder] PlaybackInfo rewrite item=${itemId} ms=${shortMs} prefix=${cleanPrefix} policy=${policy.source} source=${analysisSource} t=${elapsedMs}ms v=${analysis.videoCodec || '?'}(${analysis.transcodeVideo ? 'tx' : 'copy'}) a=${analysis.audioCodec || '?'}(${analysis.transcodeAudio ? policy.audioTarget : 'copy'}) hdr=${analysis.hdr} client="${clientName || '?'}" ua="${shortUa}"`);
      const rewritten = rewritePlaybackInfoForBrowser(payload, {
        itemId,
        routePrefix: cleanPrefix,
        transcodeVideo: analysis.transcodeVideo,
        transcodeAudio: analysis.transcodeAudio,
        videoCodec: analysis.videoCodec || '',
        sourceAudioCodec: analysis.audioCodec || '',
        videoHeight: analysis.videoHeight || 0,
        audioCodec: policy.audioTarget,
        audioChannels: policy.audioChannels,
        maxHeight: policy.maxHeight || 0,
        maxBitrate: policy.maxBitrate || '',
        durationSeconds: analysis.durationSeconds,
        audioIndex: analysis.audioIndex,
        requestedAudioIndex,
        requestedSubtitleIndex,
        hdr: analysis.hdr,
        subtitles: analysis.subtitles,
        apiKey,
        targetMsId: msId,
        policyOpts: policy,
        preferredLangs: PREFERRED_LANGS,
      });
      const out = Buffer.from(JSON.stringify(rewritten), 'utf8');
      const headers = { ...upstreamRes.headers };
      delete headers['content-length'];
      delete headers['content-encoding'];
      delete headers['transfer-encoding'];
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = out.length;
      res.writeHead(200, headers);
      res.end(out);
    });
  });

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Upstream aiostreams unreachable', detail: err.message }));
  });
  if (bodyBuf.length) upstreamReq.write(bodyBuf);
  upstreamReq.end();
}

function extractSubtitleVtt(inputUrl, subIndex, authHeaders = {}, cacheKey = '') {
  if (cacheKey) {
    const cached = getCachedVtt(cacheKey);
    if (cached) return Promise.resolve({ body: cached, cache: 'HIT' });
    const pending = inflightVtt.get(cacheKey);
    if (pending) return pending.then((r) => (r ? { body: r.body, cache: 'HIT' } : null));
  }
  const promise = new Promise((resolve) => {
    const headerLines = formatAuthHeadersForFfmpeg(authHeaders);
    const args = ['-hide_banner', '-loglevel', 'error'];
    if (headerLines) args.push('-headers', `${headerLines}\r\n`);
    args.push('-i', inputUrl, '-map', `0:${subIndex}`, '-f', 'webvtt', 'pipe:1');
    execFile('ffmpeg', args, { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      if (cacheKey) setCachedVtt(cacheKey, stdout);
      resolve({ body: stdout, cache: 'MISS' });
    });
  }).finally(() => {
    if (cacheKey) inflightVtt.delete(cacheKey);
  });
  if (cacheKey) inflightVtt.set(cacheKey, promise);
  return promise;
}

function handleSubtitleVtt(res, inputUrl, subIndex, authHeaders = {}, cacheKey = '') {
  extractSubtitleVtt(inputUrl, subIndex, authHeaders, cacheKey).then((result) => {
    if (!result) {
      res.writeHead(404);
      return res.end('Subtitle extraction failed');
    }
    res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'private, max-age=900', 'X-Transcoder-Cache': result.cache });
    res.end(result.body);
  });
}

async function handleTranscodeRequest(req, res, parsedUrl, itemId, tail, routePrefix = '/jellyfin') {
  const msId = sanitizeId(parsedUrl.searchParams.get('MediaSourceId') || itemId);
  if (!msId) {
    res.writeHead(400);
    return res.end('Invalid MediaSourceId');
  }
  const apiKey = parsedUrl.searchParams.get('api_key') || '';
  const keyQs = apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : '';
  const cleanPrefix = String(routePrefix || '/jellyfin').replace(/\/+$/, '');
  const inputUrl = `${UPSTREAM_URL.origin}${cleanPrefix}/Videos/${encodeURIComponent(itemId)}/stream?MediaSourceId=${encodeURIComponent(msId)}&Static=true${keyQs}`;

  const subMatch = tail.match(/^sub_(\d+)\.vtt$/);
  if (subMatch) {
    const subIdx = Number(subMatch[1]);
    return handleSubtitleVtt(res, inputUrl, subIdx, req.headers, `${cleanPrefix}:${itemId}:${msId}:${subIdx}`);
  }

  const transcodeVideo = parsedUrl.searchParams.get('v') === '1';
  const transcodeAudio = parsedUrl.searchParams.get('a') !== '0';
  const rawAcodec = String(parsedUrl.searchParams.get('acodec') || 'aac').toLowerCase();
  const audioCodec = rawAcodec === 'ac3' ? 'ac3' : 'aac';
  const rawAch = Number(parsedUrl.searchParams.get('ach') || (audioCodec === 'ac3' ? 6 : 2));
  const audioChannels = audioCodec === 'ac3' ? Math.max(2, Math.min(6, rawAch || 6)) : 2;
  const videoCodec = String(parsedUrl.searchParams.get('vcodec') || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  const sourceAudioCodec = String(parsedUrl.searchParams.get('sacodec') || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  const sourceHeight = Number(parsedUrl.searchParams.get('vh') || 0) || 0;
  const hdr = parsedUrl.searchParams.get('hdr') === '1';
  const durationSeconds = Number(parsedUrl.searchParams.get('dur') || 0) || 0;
  const rawAidx = parsedUrl.searchParams.get('aidx');
  const audioIndex = rawAidx !== null && /^\d+$/.test(rawAidx) ? Number(rawAidx) : null;
  const rawSidx = parsedUrl.searchParams.get('sidx');
  const burnSubIndex = rawSidx !== null && /^\d+$/.test(rawSidx) ? Number(rawSidx) : null;
  const qMaxHeight = Number(parsedUrl.searchParams.get('maxh') || 0) || 0;
  const qMaxBr = parsedUrl.searchParams.get('maxbr') || '';
  const effectiveHeight = qMaxHeight > 0 ? qMaxHeight : MAX_HEIGHT;
  const effectiveBr = qMaxBr || MAX_BITRATE;
  const acodecQs = (transcodeAudio && audioCodec !== 'aac') ? `&acodec=${audioCodec}&ach=${audioChannels}` : '';
  const vcodecQs = videoCodec ? `&vcodec=${encodeURIComponent(videoCodec)}` : '';
  const sacodecQs = sourceAudioCodec ? `&sacodec=${encodeURIComponent(sourceAudioCodec)}` : '';
  const vhQs = sourceHeight > 0 ? `&vh=${sourceHeight}` : '';
  const qs = `MediaSourceId=${encodeURIComponent(msId)}&v=${transcodeVideo ? 1 : 0}&a=${transcodeAudio ? 1 : 0}${durationSeconds > 0 ? `&dur=${encodeURIComponent(durationSeconds)}` : ''}${audioIndex !== null ? `&aidx=${audioIndex}` : ''}${burnSubIndex !== null ? `&sidx=${burnSubIndex}` : ''}${acodecQs}${vcodecQs}${sacodecQs}${vhQs}${hdr ? '&hdr=1' : ''}${qMaxHeight > 0 ? `&maxh=${qMaxHeight}` : ''}${qMaxBr ? `&maxbr=${encodeURIComponent(qMaxBr)}` : ''}${keyQs}`;
  const sessionKey = makeSessionKey({
    itemId,
    msId,
    transcodeVideo,
    transcodeAudio,
    audioCodec,
    audioChannels,
    audioIndex,
    burnSubIndex,
    hdr,
    maxHeight: effectiveHeight,
    maxBitrate: effectiveBr,
  });

  if (tail === 'master.m3u8') {
    const master = buildMasterPlaylist({ querySuffix: qs, transcodeVideo, maxHeight: effectiveHeight, sourceHeight });
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    return res.end(master);
  }

  if (tail === 'index.m3u8') {
    const vod = buildVodPlaylist(durationSeconds, qs);
    if (vod) {
      // Lazy-start FFmpeg on the first segment request so preloads/ABR switches don't spawn wasted jobs.
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      return res.end(vod);
    }
    const session = ensureTranscodeSession({
      key: sessionKey,
      inputUrl,
      authHeaders: req.headers,
      transcodeVideo,
      transcodeAudio,
      videoCodec,
      sourceAudioCodec,
      audioCodec,
      audioChannels,
      audioIndex,
      burnSubIndex,
      hdr,
      maxBitrate: effectiveBr,
      maxHeight: effectiveHeight,
      requestedSegment: 0,
    });
    const playlistPath = path.join(session.dir, 'index.m3u8');
    const ready = await waitForFile(playlistPath, SEG_TIMEOUT_MS, () => Boolean(session.fatalExit));
    if (!ready) {
      res.writeHead(session.fatalExit ? 502 : 504);
      return res.end(session.fatalExit ? 'Transcode process exited before playlist was created' : 'Transcode startup timed out');
    }
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(playlistPath, 'utf8'));
  }

  const segMatch = tail.match(/^seg_(\d{5})\.ts$/);
  if (segMatch) {
    const segNum = Number(segMatch[1]);
    const session = ensureTranscodeSession({
      key: sessionKey,
      inputUrl,
      authHeaders: req.headers,
      transcodeVideo,
      transcodeAudio,
      videoCodec,
      sourceAudioCodec,
      audioCodec,
      audioChannels,
      audioIndex,
      burnSubIndex,
      hdr,
      maxBitrate: effectiveBr,
      maxHeight: effectiveHeight,
      requestedSegment: segNum,
    });
    const segPath = path.join(session.dir, tail);
    const ready = await waitForFile(segPath, SEG_TIMEOUT_MS, () => Boolean(session.fatalExit));
    if (!ready) {
      res.writeHead(session.fatalExit ? 502 : 504);
      return res.end(session.fatalExit ? 'Transcode exited before creating segment' : 'Transcode segment timed out');
    }
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' });
    return fs.createReadStream(segPath).pipe(res);
  }

  res.writeHead(404);
  res.end('Not found');
}

function handleSignedTranscode(req, res, parsedUrl, tail) {
  if (!STREMIO_WEB_ENABLED || !SIGNING_SECRET) {
    res.writeHead(403);
    return res.end('Signed Stremio Web transcoding is disabled');
  }
  const token = parsedUrl.searchParams.get('token') || '';
  const data = verifyStreamToken(token, SIGNING_SECRET);
  if (!data) {
    res.writeHead(403);
    return res.end('Invalid or expired token');
  }
  const sessionKey = `signed_${Buffer.from(token.split('.')[0]).toString('hex').slice(0, 24)}`;
  const session = ensureTranscodeSession({
    key: sessionKey,
    inputUrl: data.url,
    transcodeVideo: Boolean(data.v),
    transcodeAudio: data.a !== false,
    requestedSegment: 0,
  });
  if (tail === 'stream.m3u8') {
    const playlistPath = path.join(session.dir, 'index.m3u8');
    return waitForFile(playlistPath, SEG_TIMEOUT_MS, () => Boolean(session.fatalExit)).then((ok) => {
      if (!ok) {
        res.writeHead(session.fatalExit ? 502 : 504);
        return res.end(session.fatalExit ? 'Transcode process exited before playlist was created' : 'Transcode startup timed out');
      }
      const raw = fs.readFileSync(playlistPath, 'utf8').replace(/(seg_\d{5}\.ts)/g, `$1?token=${encodeURIComponent(token)}`);
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      return res.end(raw);
    });
  }
  if (/^seg_\d{5}\.ts$/.test(tail)) {
    const segPath = path.join(session.dir, tail);
    return waitForFile(segPath, SEG_TIMEOUT_MS, () => Boolean(session.fatalExit)).then((ok) => {
      if (!ok) {
        res.writeHead(session.fatalExit ? 502 : 504);
        return res.end(session.fatalExit ? 'Transcode exited before creating segment' : 'Transcode segment timed out');
      }
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' });
      return fs.createReadStream(segPath).pipe(res);
    });
  }
  res.writeHead(404);
  res.end('Not found');
}

function healthSnapshot() {
  const { totalBytes } = cacheStats();
  return {
    status: 'ok',
    service: 'aio-transcoder',
    version: SERVICE_VERSION,
    encoderMode: ENCODER_MODE,
    activeJobs: sessions.size,
    maxJobs: MAX_JOBS,
    probeCacheSize: probeCache.size,
    vttCacheSize: vttCache.size,
    cacheMb: Math.round(totalBytes / (1024 * 1024)),
    cacheCapMb: Math.round(CACHE_CAP_BYTES / (1024 * 1024)),
    preferredLangs: PREFERRED_LANGS,
    cpuLoad1m: Number(os.loadavg()[0].toFixed(2)),
    memFreeMb: Math.round(os.freemem() / (1024 * 1024)),
    jobs: Array.from(sessions.values()).map((s) => ({
      key: s.key,
      encoder: s.encoderMode,
      transcodeVideo: s.transcodeVideo,
      transcodeAudio: s.transcodeAudio,
      audioCodec: s.audioCodec || 'aac',
      reason: s.reason || null,
      startSegment: s.startSegment,
      speed: s.progress?.speed || null,
      fps: s.progress?.fps || null,
      outSeconds: s.progress?.outSeconds || 0,
    })),
  };
}

function createAppServer() {
  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, 'http://localhost');
    if (parsedUrl.pathname === '/health' || parsedUrl.pathname === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(healthSnapshot()));
    }
    if (parsedUrl.pathname === '/transcoder/ui') {
      const snap = healthSnapshot();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(renderDashboardHtml(snap));
    }

    if (AIOMETADATA_URL && parsedUrl.pathname.startsWith('/poster/')) {
      return proxyToAiometadata(req, res, `${parsedUrl.pathname}${parsedUrl.search}`);
    }
    if (AIOMETADATA_URL && (parsedUrl.pathname === '/aiometa' || parsedUrl.pathname.startsWith('/aiometa/'))) {
      const stripped = parsedUrl.pathname.slice('/aiometa'.length) || '/';
      return proxyToAiometadata(req, res, `${stripped}${parsedUrl.search}`);
    }

    const jfRoute = parseJellyfinRoutePrefix(parsedUrl.pathname);
    if (jfRoute) {
      const itemId = sanitizeId(decodeURIComponent(jfRoute.itemId));
      if (itemId) {
        if (jfRoute.kind === 'playbackInfo') {
          return handlePlaybackInfo(req, res, parsedUrl, itemId, jfRoute.prefix);
        }
        if (jfRoute.kind === 'transcode') {
          return handleTranscodeRequest(req, res, parsedUrl, itemId, jfRoute.tail, jfRoute.prefix);
        }
      }
    }

    const signedMatch = parsedUrl.pathname.match(/^\/transcode\/(stream\.m3u8|seg_\d{5}\.ts)$/);
    if (signedMatch) {
      return handleSignedTranscode(req, res, parsedUrl, signedMatch[1]);
    }

    return proxyRequest(req, res);
  });

  server.on('upgrade', (req, socket, head) => {
    const upstreamSocket = net.connect(Number(UPSTREAM_URL.port || 80), UPSTREAM_URL.hostname, () => {
      const rawHeaders = Object.entries(req.headers)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
        .join('\r\n');
      upstreamSocket.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${rawHeaders}\r\n\r\n`);
      if (head && head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
    upstreamSocket.on('error', () => socket.destroy());
    socket.on('error', () => upstreamSocket.destroy());
  });

  return server;
}

function shutdownAllSessions() {
  for (const key of Array.from(sessions.keys())) {
    cleanupSession(key);
  }
}

if (require.main === module) {
  cleanupOrphanCacheDirs();
  const server = createAppServer();
  const onSignal = (sig) => {
    console.log(`[aio-transcoder] Received ${sig}, shutting down active jobs...`);
    shutdownAllSessions();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[aio-transcoder] v${SERVICE_VERSION} listening on :${PORT} -> ${UPSTREAM_URL.origin} (encoder=${ENCODER_MODE}, maxJobs=${MAX_JOBS})`);
  });
}

module.exports = {
  cleanupOrphanCacheDirs,
  createAppServer,
  escapeHtml,
  getCachedProbe,
  getCachedVtt,
  healthSnapshot,
  isPrivateOrLocalIp,
  redactSensitiveText,
  rewritePosterUrlsInJson,
  setCachedProbe,
  setCachedVtt,
  shutdownAllSessions,
  signStreamToken,
};
