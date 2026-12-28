'use strict';

const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { URL } = require('node:url');

const { detectEncoderMode } = require('./gpu_probe');
const {
  SEGMENT_DURATION,
  analyzeStreams,
  browserSupportsHevc,
  buildFfmpegArgs,
  buildMasterPlaylist,
  buildVodPlaylist,
  isBrowserUserAgent,
  normalizeLangList,
  parseProgressChunk,
  rewritePlaybackInfoForBrowser,
  sanitizeId,
  signStreamToken,
  verifyStreamToken,
} = require('./codec_policy');

const PORT = Number(process.env.PORT || 3001);
const UPSTREAM_URL = new URL(process.env.UPSTREAM_URL || 'http://aiostreams:3000');
const CACHE_ROOT = process.env.TRANSCODER_CACHE_DIR || path.join(os.tmpdir(), 'transcode-cache');
const MAX_JOBS = Math.max(1, Number(process.env.TRANSCODER_MAX_JOBS || 2));
const IDLE_MS = Math.max(15000, Number(process.env.TRANSCODER_IDLE_SECONDS || 60) * 1000);
const CACHE_CAP_BYTES = Math.max(256, Number(process.env.TRANSCODER_CACHE_MB || 1536)) * 1024 * 1024;
const PREFERRED_LANGS = normalizeLangList(process.env.TRANSCODER_PREFERRED_LANG || 'eng,en');
const MAX_BITRATE = process.env.TRANSCODER_MAX_BITRATE || '';
const MAX_HEIGHT = Number(process.env.TRANSCODER_MAX_HEIGHT || 0) || 0;
const STREMIO_WEB_ENABLED = String(process.env.TRANSCODER_STREMIO_WEB || 'false').toLowerCase() === 'true';
const SIGNING_SECRET = process.env.TRANSCODER_SECRET || process.env.SECRET_KEY || '';
const PROBE_CACHE_TTL_MS = 15 * 60 * 1000;
const ENCODER_MODE = detectEncoderMode(process.env.TRANSCODER_HWACCEL || 'auto');

fs.mkdirSync(CACHE_ROOT, { recursive: true });

// sessionKey -> session state
const sessions = new Map();
// probeCacheKey -> { analysis, expiresAt }
const probeCache = new Map();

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
    if (!fs.existsSync(s.dir)) continue;
    for (const name of fs.readdirSync(s.dir)) {
      if (!/^seg_\d{5}\.ts$/.test(name)) continue;
      const full = path.join(s.dir, name);
      const st = fs.statSync(full);
      totalBytes += st.size;
      entries.push({ full, size: st.size, mtimeMs: st.mtimeMs });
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

function probeUpstreamStream(streamUrl, authHeaders = {}, allowHevc = false, cacheKey = '') {
  if (cacheKey) {
    const cached = getCachedProbe(cacheKey);
    if (cached) return Promise.resolve(cached);
  }
  return new Promise((resolve) => {
    const headerLines = Object.entries(authHeaders)
      .filter(([k, v]) => /^(authorization|x-emby-token|x-mediabrowser-token)$/i.test(k) && typeof v === 'string')
      .map(([k, v]) => `${k}: ${v}`)
      .join('\r\n');
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      '-analyzeduration', '2000000',
      '-probesize', '2000000',
    ];
    if (headerLines) args.push('-headers', `${headerLines}\r\n`);
    args.push(streamUrl);
    execFile('ffprobe', args, { timeout: 7000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      try {
        const analysis = analyzeStreams(JSON.parse(stdout), { preferredLangs: PREFERRED_LANGS, allowHevc });
        if (cacheKey) setCachedProbe(cacheKey, analysis);
        resolve(analysis);
      } catch (_) {
        resolve(null);
      }
    });
  });
}

function waitForFile(filePath, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const check = () => {
      if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(check, 200);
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
    startSeconds,
    startNumber: startSegment,
    audioStreamIndex: session.audioIndex,
    burnSubIndex: session.burnSubIndex,
    transcodeVideo: session.transcodeVideo,
    transcodeAudio: session.transcodeAudio,
    encoderMode,
    hdr: session.hdr,
    maxBitrate: session.maxBitrate || MAX_BITRATE,
    maxHeight: session.maxHeight || MAX_HEIGHT,
    outputDir: session.dir,
  });
  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout?.on('data', (chunk) => {
    session.progress = parseProgressChunk(chunk, session.progress);
  });
  proc.stderr?.on('data', (chunk) => {
    const msg = String(chunk).trim();
    if (msg) console.error(`[transcoder:${session.key}] ${msg}`);
  });
  proc.on('exit', (code) => {
    if (session.proc !== proc) return;
    session.exited = true;
    const segFile = path.join(session.dir, `seg_${String(startSegment).padStart(5, '0')}.ts`);
    if (code && code !== 0 && encoderMode !== 'libx264' && !fs.existsSync(segFile) && !session.fellBackToCpu) {
      console.warn(`[transcoder:${session.key}] Hardware encoder '${encoderMode}' failed (code=${code}); falling back to libx264`);
      session.fellBackToCpu = true;
      session.encoderMode = 'libx264';
      spawnFfmpegForSession(session, startSegment, true);
    }
  });
  session.proc = proc;
  session.startSegment = startSegment;
  session.lastSpawnMs = Date.now();
  session.exited = false;
}

function ensureTranscodeSession({
  key,
  inputUrl,
  transcodeVideo,
  transcodeAudio,
  audioIndex = null,
  burnSubIndex = null,
  hdr = false,
  maxBitrate = '',
  maxHeight = 0,
  requestedSegment = 0,
}) {
  let session = sessions.get(key);
  if (session) {
    session.lastAccess = Date.now();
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
    audioIndex,
    burnSubIndex,
    hdr,
    maxBitrate,
    maxHeight,
    encoderMode: ENCODER_MODE,
    fellBackToCpu: false,
    progress: {},
    inputUrl,
    startSegment: requestedSegment,
    exited: false,
  };
  sessions.set(key, session);
  spawnFfmpegForSession(session, requestedSegment);
  return session;
}

function proxyRequest(req, res) {
  const options = {
    hostname: UPSTREAM_URL.hostname,
    port: UPSTREAM_URL.port || 80,
    path: req.url,
    method: req.method,
    headers: {
      ...req.headers,
      host: req.headers.host || `${UPSTREAM_URL.hostname}:${UPSTREAM_URL.port || 80}`,
    },
  };
  const upstreamReq = http.request(options, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
    upstreamRes.pipe(res);
  });
  upstreamReq.on('error', (err) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Upstream aiostreams unreachable', detail: err.message }));
  });
  req.pipe(upstreamReq);
}

async function handlePlaybackInfo(req, res, parsedUrl, itemId) {
  const bodyChunks = [];
  for await (const chunk of req) bodyChunks.push(chunk);
  const bodyBuf = Buffer.concat(bodyChunks);

  let deviceProfile = null;
  try {
    if (bodyBuf.length) deviceProfile = JSON.parse(bodyBuf.toString('utf8'))?.DeviceProfile || null;
  } catch (_) {}

  const options = {
    hostname: UPSTREAM_URL.hostname,
    port: UPSTREAM_URL.port || 80,
    path: req.url,
    method: req.method,
    headers: {
      ...req.headers,
      host: req.headers.host || `${UPSTREAM_URL.hostname}:${UPSTREAM_URL.port || 80}`,
      'content-length': Buffer.byteLength(bodyBuf),
    },
  };

  const upstreamReq = http.request(options, (upstreamRes) => {
    const chunks = [];
    upstreamRes.on('data', (c) => chunks.push(c));
    upstreamRes.on('end', async () => {
      const raw = Buffer.concat(chunks);
      const isJson = String(upstreamRes.headers['content-type'] || '').includes('application/json');
      const ua = req.headers['user-agent'];
      if (upstreamRes.statusCode !== 200 || !isJson || !isBrowserUserAgent(ua)) {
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

      const firstMs = Array.isArray(payload?.MediaSources) ? payload.MediaSources[0] : null;
      const msId = sanitizeId(String(firstMs?.Id || itemId));
      if (!firstMs || !msId) {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        res.end(raw);
        return;
      }

      const apiKey = parsedUrl.searchParams.get('api_key') || parsedUrl.searchParams.get('ApiKey') || '';
      const keyQs = apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : '';
      const probeUrl = `${UPSTREAM_URL.origin}/jellyfin/Videos/${encodeURIComponent(itemId)}/stream?MediaSourceId=${encodeURIComponent(msId)}&Static=true${keyQs}`;
      const allowHevc = browserSupportsHevc(deviceProfile, ua);
      const cacheKey = `${itemId}:${msId}:${allowHevc ? 1 : 0}`;
      const analysis = await probeUpstreamStream(probeUrl, req.headers, allowHevc, cacheKey);

      if (!analysis || (!analysis.transcodeVideo && !analysis.transcodeAudio)) {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        res.end(raw);
        return;
      }

      const rewritten = rewritePlaybackInfoForBrowser(payload, {
        itemId,
        transcodeVideo: analysis.transcodeVideo,
        transcodeAudio: analysis.transcodeAudio,
        durationSeconds: analysis.durationSeconds,
        audioIndex: analysis.audioIndex,
        hdr: analysis.hdr,
        subtitles: analysis.subtitles,
        apiKey,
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

function handleSubtitleVtt(res, inputUrl, subIndex) {
  const args = ['-hide_banner', '-loglevel', 'error', '-i', inputUrl, '-map', `0:${subIndex}`, '-f', 'webvtt', 'pipe:1'];
  execFile('ffmpeg', args, { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
    if (err || !stdout) {
      res.writeHead(404);
      return res.end('Subtitle extraction failed');
    }
    res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(stdout);
  });
}

async function handleTranscodeRequest(req, res, parsedUrl, itemId, tail) {
  const msId = sanitizeId(parsedUrl.searchParams.get('MediaSourceId') || itemId);
  if (!msId) {
    res.writeHead(400);
    return res.end('Invalid MediaSourceId');
  }
  const apiKey = parsedUrl.searchParams.get('api_key') || '';
  const keyQs = apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : '';
  const inputUrl = `${UPSTREAM_URL.origin}/jellyfin/Videos/${encodeURIComponent(itemId)}/stream?MediaSourceId=${encodeURIComponent(msId)}&Static=true${keyQs}`;

  const subMatch = tail.match(/^sub_(\d+)\.vtt$/);
  if (subMatch) {
    return handleSubtitleVtt(res, inputUrl, Number(subMatch[1]));
  }

  const transcodeVideo = parsedUrl.searchParams.get('v') === '1';
  const transcodeAudio = parsedUrl.searchParams.get('a') !== '0';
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
  const qs = `MediaSourceId=${encodeURIComponent(msId)}&v=${transcodeVideo ? 1 : 0}&a=${transcodeAudio ? 1 : 0}${durationSeconds > 0 ? `&dur=${encodeURIComponent(durationSeconds)}` : ''}${audioIndex !== null ? `&aidx=${audioIndex}` : ''}${burnSubIndex !== null ? `&sidx=${burnSubIndex}` : ''}${hdr ? '&hdr=1' : ''}${qMaxHeight > 0 ? `&maxh=${qMaxHeight}` : ''}${qMaxBr ? `&maxbr=${encodeURIComponent(qMaxBr)}` : ''}${keyQs}`;
  const sessionKey = `${itemId}_${msId}_v${transcodeVideo ? 1 : 0}_a${transcodeAudio ? 1 : 0}_i${audioIndex ?? 'd'}_s${burnSubIndex ?? 'n'}_h${effectiveHeight}`;
  if (!sanitizeId(sessionKey)) {
    res.writeHead(400);
    return res.end('Invalid session');
  }

  if (tail === 'master.m3u8') {
    const master = buildMasterPlaylist({ querySuffix: qs, transcodeVideo, maxHeight: MAX_HEIGHT });
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    return res.end(master);
  }

  if (tail === 'index.m3u8') {
    const vod = buildVodPlaylist(durationSeconds, qs);
    const session = ensureTranscodeSession({
      key: sessionKey,
      inputUrl,
      transcodeVideo,
      transcodeAudio,
      audioIndex,
      burnSubIndex,
      hdr,
      maxBitrate: effectiveBr,
      maxHeight: effectiveHeight,
      requestedSegment: 0,
    });
    if (vod) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      return res.end(vod);
    }
    const playlistPath = path.join(session.dir, 'index.m3u8');
    const ready = await waitForFile(playlistPath, 15000);
    if (!ready) {
      res.writeHead(504);
      return res.end('Transcode startup timed out');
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
      transcodeVideo,
      transcodeAudio,
      audioIndex,
      burnSubIndex,
      hdr,
      maxBitrate: effectiveBr,
      maxHeight: effectiveHeight,
      requestedSegment: segNum,
    });
    const segPath = path.join(session.dir, tail);
    const ready = await waitForFile(segPath, 15000);
    if (!ready) {
      res.writeHead(404);
      return res.end('Segment not found');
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
    return waitForFile(playlistPath, 15000).then((ok) => {
      if (!ok) {
        res.writeHead(504);
        return res.end('Transcode startup timed out');
      }
      const raw = fs.readFileSync(playlistPath, 'utf8').replace(/(seg_\d{5}\.ts)/g, `$1?token=${encodeURIComponent(token)}`);
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      return res.end(raw);
    });
  }
  if (/^seg_\d{5}\.ts$/.test(tail)) {
    const segPath = path.join(session.dir, tail);
    return waitForFile(segPath, 15000).then((ok) => {
      if (!ok) {
        res.writeHead(404);
        return res.end('Segment not found');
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
    encoderMode: ENCODER_MODE,
    activeJobs: sessions.size,
    maxJobs: MAX_JOBS,
    probeCacheSize: probeCache.size,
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
    if (parsedUrl.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(healthSnapshot()));
    }
    if (parsedUrl.pathname === '/transcoder/ui') {
      const snap = healthSnapshot();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><head><title>aio-transcoder</title></head><body style="font-family:monospace;background:#0b1118;color:#e2e8f0;padding:24px"><h2>aio-transcoder</h2><pre>${JSON.stringify(snap, null, 2)}</pre></body></html>`);
    }

    const pbMatch = parsedUrl.pathname.match(/^\/(?:jellyfin\/)?Items\/([^/]+)\/PlaybackInfo$/i);
    if (pbMatch) {
      const itemId = sanitizeId(decodeURIComponent(pbMatch[1]));
      if (itemId) return handlePlaybackInfo(req, res, parsedUrl, itemId);
    }

    const tcMatch = parsedUrl.pathname.match(/^\/(?:jellyfin\/)?Videos\/([^/]+)\/transcode\/([^/]+)$/i);
    if (tcMatch) {
      const itemId = sanitizeId(decodeURIComponent(tcMatch[1]));
      if (itemId) return handleTranscodeRequest(req, res, parsedUrl, itemId, tcMatch[2]);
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

if (require.main === module) {
  const server = createAppServer();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[aio-transcoder] Listening on :${PORT} -> ${UPSTREAM_URL.origin} (encoder=${ENCODER_MODE}, maxJobs=${MAX_JOBS})`);
  });
}

module.exports = { createAppServer, getCachedProbe, healthSnapshot, setCachedProbe, signStreamToken };
