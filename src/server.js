'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { URL } = require('node:url');

const { detectEncoderMode, resolveDriDevice } = require('./gpu_probe');
const {
  SEGMENT_DURATION,
  analyzePlaybackInfoMediaStreams,
  analyzeStreams,
  buildFfmpegArgs,
  buildMasterPlaylist,
  buildTranscodeReason,
  buildVodPlaylist,
  chooseEvictionKey,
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
const {
  createProxyHandlers,
  formatAuthHeadersForFfmpeg,
  isPrivateOrLocalIp,
  redactSensitiveText,
  rewritePosterUrlsInJson,
} = require('./proxy');
const {
  createDecisionLog,
  escapeHtml,
  renderDashboardHtml,
} = require('./dashboard');

const SERVICE_VERSION = '1.8.0';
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
const CACHE_ROOT = process.env.TRANSCODER_CACHE_DIR || path.join(os.tmpdir(), 'transcode-cache');
const MAX_JOBS = Math.max(1, Number(process.env.TRANSCODER_MAX_JOBS || 2));
const IDLE_MS = Math.max(15000, Number(process.env.TRANSCODER_IDLE_SECONDS || 60) * 1000);
const SEG_TIMEOUT_MS = Math.min(120000, Math.max(5000, Number(process.env.TRANSCODER_SEG_TIMEOUT_MS || 30000)));
const CACHE_CAP_BYTES = Math.max(256, Number(process.env.TRANSCODER_CACHE_MB || 1536)) * 1024 * 1024;
const PREFERRED_LANGS = normalizeLangList(process.env.TRANSCODER_PREFERRED_LANG || 'eng,en');
const MAX_BITRATE = process.env.TRANSCODER_MAX_BITRATE || '';
const MAX_HEIGHT = Number(process.env.TRANSCODER_MAX_HEIGHT || 0) || 0;
const AUDIO_NORMALIZE = String(process.env.TRANSCODER_AUDIO_NORMALIZE || 'false').toLowerCase() === 'true';
const STREMIO_WEB_ENABLED = String(process.env.TRANSCODER_STREMIO_WEB || 'false').toLowerCase() === 'true';
const SIGNING_SECRET = process.env.TRANSCODER_SECRET || process.env.SECRET_KEY || '';
const DRI_DEVICE = resolveDriDevice(process.env.TRANSCODER_DRI_DEVICE || '/dev/dri/renderD128');
const PROBE_CACHE_TTL_MS = 15 * 60 * 1000;
const VTT_CACHE_TTL_MS = 15 * 60 * 1000;
const VTT_CACHE_MAX_ENTRIES = 64;
const VTT_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const CACHE_STATS_TTL_MS = 2500;
const ENCODER_MODE = detectEncoderMode(process.env.TRANSCODER_HWACCEL || 'auto', DRI_DEVICE);

fs.mkdirSync(CACHE_ROOT, { recursive: true });

const sessions = new Map();
const probeCache = new Map();
const vttCache = new Map();
const inflightProbes = new Map();
const inflightVtt = new Map();
const decisionLog = createDecisionLog(50);
const stats = {
  mediaStreamsHits: 0,
  cacheHits: 0,
  ffprobeHits: 0,
  passthroughs: 0,
  rewrites: 0,
  hwFallbacks: 0,
  killedJobs: 0,
  startedAt: Date.now(),
};
let cachedStatsSnapshot = { value: null, expiresAt: 0 };

const { proxyRequest, proxyToAiometadata } = createProxyHandlers({
  upstreamUrl: UPSTREAM_URL,
  upstreamAgent: UPSTREAM_AGENT,
  aiometadataUrl: AIOMETADATA_URL,
  aiometadataAgent: AIOMETADATA_AGENT,
  imageProxyEnabled: IMAGE_PROXY_ENABLED,
});

function invalidateCacheStats() {
  cachedStatsSnapshot = { value: null, expiresAt: 0 };
}

function cleanupOrphanCacheDirs() {
  try {
    for (const entry of fs.readdirSync(CACHE_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (sessions.has(entry.name)) continue;
      fs.rmSync(path.join(CACHE_ROOT, entry.name), { recursive: true, force: true });
    }
    invalidateCacheStats();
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
  if (!s) return false;
  sessions.delete(key);
  stopProc(s);
  try {
    fs.rmSync(s.dir, { recursive: true, force: true });
  } catch (_) {}
  invalidateCacheStats();
  return true;
}

function cacheStats(force = false) {
  const now = Date.now();
  if (!force && cachedStatsSnapshot.value && now < cachedStatsSnapshot.expiresAt) {
    return cachedStatsSnapshot.value;
  }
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
  const value = { totalBytes, entries };
  cachedStatsSnapshot = { value, expiresAt: now + CACHE_STATS_TTL_MS };
  return value;
}

function pruneCacheIfNeeded() {
  try {
    const current = cacheStats(true);
    let totalBytes = current.totalBytes;
    if (totalBytes <= CACHE_CAP_BYTES) return;
    current.entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of current.entries) {
      if (totalBytes <= CACHE_CAP_BYTES * 0.8) break;
      try {
        fs.unlinkSync(e.full);
        totalBytes -= e.size;
      } catch (_) {}
    }
    invalidateCacheStats();
  } catch (_) {}
}

function clearAllCaches() {
  const stopped = sessions.size;
  shutdownAllSessions();
  probeCache.clear();
  vttCache.clear();
  cleanupOrphanCacheDirs();
  invalidateCacheStats();
  return stopped;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, s] of sessions.entries()) {
    if (now - s.lastAccess > IDLE_MS) cleanupSession(key);
  }
  pruneCacheIfNeeded();
}, 15000).unref();

function evictOldestIfNeeded(incoming = {}) {
  while (sessions.size >= MAX_JOBS) {
    const evictKey = chooseEvictionKey(sessions.entries(), incoming);
    if (evictKey) cleanupSession(evictKey);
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
    driDevice: DRI_DEVICE,
    normalizeAudio: AUDIO_NORMALIZE,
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
    if (msg) console.error(`[transcoder:${session.key}] ${redactSensitiveText(msg)}`);
  });
  proc.on('exit', (code) => {
    if (session.proc !== proc) return;
    session.progress = parser.flush();
    session.exited = true;
    const segFile = path.join(session.dir, `seg_${String(startSegment).padStart(5, '0')}.ts`);
    if (code && code !== 0 && encoderMode !== 'libx264' && !fs.existsSync(segFile) && !session.fellBackToCpu) {
      console.warn(`[transcoder:${session.key}] Hardware encoder '${encoderMode}' failed (code=${code}); falling back to libx264`);
      stats.hwFallbacks += 1;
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
  itemId = '',
  msId = '',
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
  evictOldestIfNeeded({ itemId, msId });
  const dir = path.join(CACHE_ROOT, key);
  fs.mkdirSync(dir, { recursive: true });
  session = {
    key,
    itemId,
    msId,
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

function handleActiveEncodingsDelete(req, res, parsedUrl) {
  const playSessionId = String(parsedUrl.searchParams.get('PlaySessionId') || '').trim();
  const msId = sanitizeId(parsedUrl.searchParams.get('MediaSourceId') || '');
  let killed = 0;
  for (const [key, s] of Array.from(sessions.entries())) {
    if (playSessionId && key.includes(playSessionId)) {
      if (cleanupSession(key)) killed += 1;
    } else if (msId && s.msId === msId) {
      if (cleanupSession(key)) killed += 1;
    } else if (!playSessionId && !msId && sessions.size === 1) {
      if (cleanupSession(key)) killed += 1;
    }
  }
  stats.killedJobs += killed;
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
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
        if (upstreamRes.statusCode === 200 && isJson && policy.passthrough) {
          stats.passthroughs += 1;
          decisionLog.push({
            itemId,
            client: clientName || String(ua || '').slice(0, 32),
            policy: policy.source,
            source: 'none',
            action: 'passthrough',
            reason: 'Direct Play',
            elapsedMs: 0,
          });
          if (policy.source === 'local-decoder') {
            console.log(`[transcoder] PlaybackInfo passthrough item=${itemId} prefix=${cleanPrefix} policy=${policy.source} client="${clientName || '?'}"`);
          }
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

      let analysis = getCachedProbe(cacheKey);
      let analysisSource = analysis ? 'cache' : '';
      if (analysis) {
        stats.cacheHits += 1;
      } else {
        const fromMeta = analyzePlaybackInfoMediaStreams(firstMs, { preferredLangs: PREFERRED_LANGS, ...policy });
        if (fromMeta && fromMeta.videoCodec && fromMeta.audioCodec) {
          analysis = fromMeta;
          analysisSource = 'mediaStreams';
          stats.mediaStreamsHits += 1;
          setCachedProbe(cacheKey, analysis);
        } else {
          analysis = await probeUpstreamStream(probeUrl, req.headers, policy, cacheKey);
          if (analysis) {
            analysisSource = 'ffprobe';
            stats.ffprobeHits += 1;
          } else if (fromMeta) {
            analysis = fromMeta;
            analysisSource = 'mediaStreams-partial';
            stats.mediaStreamsHits += 1;
          } else {
            analysisSource = 'none';
          }
        }
      }
      const elapsedMs = Date.now() - t0;

      if (!analysis || (!analysis.transcodeVideo && !analysis.transcodeAudio)) {
        stats.passthroughs += 1;
        decisionLog.push({
          itemId,
          msId: shortMs,
          client: clientName || shortUa,
          policy: policy.source,
          source: analysisSource,
          action: 'passthrough',
          reason: `${analysis?.videoCodec || '?'} / ${analysis?.audioCodec || '?'}`,
          elapsedMs,
        });
        console.log(`[transcoder] PlaybackInfo passthrough item=${itemId} ms=${shortMs} prefix=${cleanPrefix} policy=${policy.source} source=${analysisSource} t=${elapsedMs}ms video=${analysis?.videoCodec || '?'} audio=${analysis?.audioCodec || '?'} client="${clientName || '?'}" ua="${shortUa}"`);
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        res.end(raw);
        return;
      }

      const reason = buildTranscodeReason({
        videoCodec: analysis.videoCodec || '',
        audioCodec: analysis.audioCodec || '',
        transcodeVideo: analysis.transcodeVideo,
        transcodeAudio: analysis.transcodeAudio,
        audioTarget: policy.audioTarget,
        audioChannels: policy.audioChannels,
        hdr: analysis.hdr,
      });
      stats.rewrites += 1;
      decisionLog.push({
        itemId,
        msId: shortMs,
        client: clientName || shortUa,
        policy: policy.source,
        source: analysisSource,
        action: 'rewrite',
        reason,
        elapsedMs,
      });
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
    res.end(JSON.stringify({ error: 'Upstream aiostreams unreachable', detail: redactSensitiveText(err.message) }));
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
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      return res.end(vod);
    }
    const session = ensureTranscodeSession({
      key: sessionKey,
      itemId,
      msId,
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
      itemId,
      msId,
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
    driDevice: ENCODER_MODE === 'vaapi' || ENCODER_MODE === 'qsv' ? DRI_DEVICE : null,
    audioNormalize: AUDIO_NORMALIZE,
    uptimeSeconds: Math.floor((Date.now() - stats.startedAt) / 1000),
    activeJobs: sessions.size,
    maxJobs: MAX_JOBS,
    probeCacheSize: probeCache.size,
    vttCacheSize: vttCache.size,
    cacheMb: Math.round(totalBytes / (1024 * 1024)),
    cacheCapMb: Math.round(CACHE_CAP_BYTES / (1024 * 1024)),
    preferredLangs: PREFERRED_LANGS,
    cpuLoad1m: Number(os.loadavg()[0].toFixed(2)),
    memFreeMb: Math.round(os.freemem() / (1024 * 1024)),
    stats: {
      mediaStreamsHits: stats.mediaStreamsHits,
      cacheHits: stats.cacheHits,
      ffprobeHits: stats.ffprobeHits,
      passthroughs: stats.passthroughs,
      rewrites: stats.rewrites,
      hwFallbacks: stats.hwFallbacks,
      killedJobs: stats.killedJobs,
    },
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
    recentDecisions: decisionLog.list(),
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
    if (req.method === 'POST' && parsedUrl.pathname === '/api/cache/clear') {
      if (req.headers['x-transcoder-action'] !== '1') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Missing X-Transcoder-Action header' }));
      }
      const stoppedJobs = clearAllCaches();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, stoppedJobs }));
    }
    const killMatch = req.method === 'POST' && parsedUrl.pathname.match(/^\/api\/jobs\/([^/]+)\/kill$/);
    if (killMatch) {
      if (req.headers['x-transcoder-action'] !== '1') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Missing X-Transcoder-Action header' }));
      }
      const jobKey = sanitizeId(decodeURIComponent(killMatch[1]));
      const killed = jobKey ? cleanupSession(jobKey) : false;
      if (killed) stats.killedJobs += 1;
      res.writeHead(killed ? 200 : 404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: killed, key: jobKey }));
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
      if (jfRoute.kind === 'activeEncodings' && req.method === 'DELETE') {
        return handleActiveEncodingsDelete(req, res, parsedUrl);
      }
      if (jfRoute.itemId) {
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
    console.log(`[aio-transcoder] v${SERVICE_VERSION} listening on :${PORT} -> ${UPSTREAM_URL.origin} (encoder=${ENCODER_MODE}, dri=${DRI_DEVICE}, maxJobs=${MAX_JOBS})`);
  });
}

module.exports = {
  cleanupOrphanCacheDirs,
  clearAllCaches,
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
