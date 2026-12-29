'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { detectEncoderMode, resolveDriDevice } = require('../src/gpu_probe.js');
const {
  analyzePlaybackInfoMediaStreams,
  analyzeStreams,
  browserSupportsHevc,
  buildFfmpegArgs,
  buildMasterPlaylist,
  buildTranscodeReason,
  buildVodPlaylist,
  chooseEvictionKey,
  createProgressParser,
  evaluateDeviceProfile,
  extractClientName,
  extractSubtitleStreams,
  isBrowserUserAgent,
  isHdrStream,
  makeSessionKey,
  needsAudioTranscode,
  needsVideoTranscode,
  parseJellyfinRoutePrefix,
  parseProgressChunk,
  rewritePlaybackInfoForBrowser,
  sanitizeId,
  scaleBitrate,
  selectBestAudioStream,
  signStreamToken,
  verifyStreamToken,
} = require('../src/codec_policy.js');
const {
  createDecisionLog,
} = require('../src/dashboard.js');
const {
  shouldRewriteJsonPath,
} = require('../src/proxy.js');
const {
  cleanupOrphanCacheDirs,
  clearAllCaches,
  createAppServer,
  escapeHtml,
  getCachedProbe,
  getCachedVtt,
  isPrivateOrLocalIp,
  redactSensitiveText,
  rewritePosterUrlsInJson,
  setCachedProbe,
  setCachedVtt,
} = require('../src/server.js');

test('isBrowserUserAgent and browserSupportsHevc handle Chrome, Safari, and native apps', () => {
  assert.equal(isBrowserUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36'), true);
  assert.equal(isBrowserUserAgent('JellyfinMediaPlayer/1.11.1'), false);
  assert.equal(browserSupportsHevc({ DirectPlayProfiles: [{ VideoCodec: 'h264,hevc' }] }, 'Chrome'), true);
  assert.equal(browserSupportsHevc(null, 'Mozilla/5.0 (Macintosh) Version/17.0 Safari/605.1.15'), true);
  assert.equal(browserSupportsHevc(null, 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36'), false);
});

test('selectBestAudioStream, extractSubtitleStreams, and isHdrStream analyze text + bitmap subs', () => {
  const probe = {
    format: { duration: '5400.5' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'hevc', pix_fmt: 'yuv420p10le', color_transfer: 'smpte2084' },
      { index: 1, codec_type: 'audio', codec_name: 'eac3', tags: { language: 'eng' } },
      { index: 2, codec_type: 'audio', codec_name: 'aac', tags: { language: 'eng' } },
      { index: 3, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng', title: 'English' }, disposition: { default: 1 } },
      { index: 4, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng', title: 'PGS' } },
    ],
  };
  const res = analyzeStreams(probe, { preferredLangs: ['eng', 'en'], allowHevc: false });
  assert.equal(res.hdr, true);
  assert.equal(res.transcodeVideo, true);
  assert.equal(res.transcodeAudio, false);
  assert.equal(res.audioIndex, 2);
  assert.equal(res.subtitles.length, 2);
  assert.equal(res.subtitles[0].isBitmap, false);
  assert.equal(res.subtitles[1].isBitmap, true);
  assert.equal(isHdrStream(probe.streams[0]), true);
  assert.equal(needsVideoTranscode(probe.streams[0], { allowHevc: true }), false);
  assert.equal(needsAudioTranscode(probe.streams[1]), true);
  assert.equal(selectBestAudioStream([probe.streams[1]], ['eng']).index, 1);
  assert.equal(extractSubtitleStreams(probe.streams).length, 2);
});

test('buildFfmpegArgs supports HDR tone-map, PGS burn-in overlay, -progress, and multi-GPU modes', () => {
  const cpuHdr = buildFfmpegArgs({
    inputUrl: 'http://aiostreams:3000/jellyfin/Videos/x/stream',
    startSeconds: 120,
    startNumber: 30,
    audioStreamIndex: 2,
    burnSubIndex: 4,
    transcodeVideo: true,
    transcodeAudio: true,
    encoderMode: 'libx264',
    hdr: true,
    maxBitrate: '8M',
    maxHeight: 1080,
    outputDir: '/tmp/tc/s1',
  });
  assert.ok(cpuHdr.includes('-progress') && cpuHdr[cpuHdr.indexOf('-progress') + 1] === 'pipe:1');
  assert.ok(cpuHdr.includes('-ss') && cpuHdr[cpuHdr.indexOf('-ss') + 1] === '120');
  assert.ok(cpuHdr.includes('-filter_complex'));
  assert.ok(cpuHdr.some((a) => a.includes('[0:v:0][0:4]overlay') && a.includes('tonemap=tonemap=hable')));
  assert.ok(cpuHdr.includes('-maxrate') && cpuHdr[cpuHdr.indexOf('-maxrate') + 1] === '8M');
  assert.ok(cpuHdr.includes('-bufsize') && cpuHdr[cpuHdr.indexOf('-bufsize') + 1] === '16M');
  assert.ok(cpuHdr.includes('independent_segments+temp_file'));

  const nvenc = buildFfmpegArgs({
    inputUrl: 'http://aiostreams:3000/jellyfin/Videos/x/stream',
    transcodeVideo: true,
    transcodeAudio: false,
    encoderMode: 'nvenc',
    hdr: true,
    outputDir: '/tmp/tc/s2',
  });
  assert.ok(nvenc.includes('h264_nvenc'));
  assert.ok(nvenc.some((a) => a.includes('tonemap=tonemap=hable')));
  assert.ok(nvenc.includes('-c:a') && nvenc[nvenc.indexOf('-c:a') + 1] === 'copy');

  const vaapiHdr = buildFfmpegArgs({
    inputUrl: 'http://aiostreams:3000/jellyfin/Videos/x/stream',
    transcodeVideo: true,
    transcodeAudio: true,
    encoderMode: 'vaapi',
    hdr: true,
    maxHeight: 1080,
    outputDir: '/tmp/tc/s3',
  });
  assert.ok(vaapiHdr.includes('h264_vaapi'));
  assert.ok(vaapiHdr.some((a) => a.includes('tonemap=tonemap=hable') && a.includes('hwupload')));
});

test('buildMasterPlaylist, buildVodPlaylist, parseProgressChunk, and rewritePlaybackInfoForBrowser work together', () => {
  const master = buildMasterPlaylist({ querySuffix: 'MediaSourceId=ms1&v=1&a=1', transcodeVideo: true, maxHeight: 0 });
  assert.ok(master.includes('index.m3u8?MediaSourceId=ms1&v=1&a=1'));
  assert.ok(master.includes('RESOLUTION=1280x720'));

  const m3u8 = buildVodPlaylist(10.5, 'MediaSourceId=ms1', 4);
  assert.ok(m3u8.includes('#EXT-X-PLAYLIST-TYPE:VOD'));
  assert.ok(m3u8.includes('#EXTINF:2.500,\nseg_00002.ts?MediaSourceId=ms1'));

  const prog = parseProgressChunk('fps=58.2\nout_time_ms=12000000\nspeed=2.42x\n');
  assert.deepEqual(prog, { fps: 58.2, outSeconds: 12, speed: '2.42x' });

  const rewritten = rewritePlaybackInfoForBrowser(
    { MediaSources: [{ Id: 'ms1', SupportsDirectPlay: true, SupportsTranscoding: false, MediaStreams: [] }] },
    {
      itemId: 'item1',
      transcodeVideo: true,
      transcodeAudio: true,
      durationSeconds: 3600,
      audioIndex: 2,
      hdr: true,
      subtitles: [
        { index: 3, codec: 'subrip', isBitmap: false, language: 'eng', title: 'English', isDefault: true, isForced: false },
        { index: 4, codec: 'hdmv_pgs_subtitle', isBitmap: true, language: 'eng', title: 'PGS', isDefault: false, isForced: false },
      ],
      apiKey: 'tok',
    }
  );
  assert.equal(rewritten.MediaSources[0].SupportsTranscoding, true);
  const subs = rewritten.MediaSources[0].MediaStreams.filter((s) => s.Type === 'Subtitle');
  assert.equal(subs.length, 2);
  assert.equal(subs[0].DeliveryMethod, 'External');
  assert.equal(subs[1].DeliveryMethod, 'Encode');
});

test('signStreamToken, verifyStreamToken, and probeCache enforce security and caching', () => {
  const secret = 'test-secret-123';
  const tok = signStreamToken({ url: 'https://cdn.example/video.mkv', v: 1, exp: Date.now() + 60000 }, secret);
  assert.equal(verifyStreamToken(tok, secret).url, 'https://cdn.example/video.mkv');
  assert.equal(verifyStreamToken(tok + 'x', secret), null);
  assert.equal(sanitizeId('../etc'), null);
  assert.equal(detectEncoderMode('none'), 'libx264');

  setCachedProbe('item1:ms1:0', { transcodeVideo: false, transcodeAudio: true });
  assert.deepEqual(getCachedProbe('item1:ms1:0'), { transcodeVideo: false, transcodeAudio: true });
});

test('HTTP server exposes /health with CPU/RAM telemetry, /transcoder/ui, and signed guard', async () => {
  const app = createAppServer();
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const port = app.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.service, 'aio-transcoder');
    assert.equal(body.version, '1.8.0');
    assert.equal(typeof body.cpuLoad1m, 'number');
    assert.equal(typeof body.memFreeMb, 'number');
    assert.equal(typeof body.vttCacheSize, 'number');

    const statusRes = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).version, '1.8.0');

    const ui = await fetch(`http://127.0.0.1:${port}/transcoder/ui`);
    assert.equal(ui.status, 200);
    const uiHtml = await ui.text();
    assert.ok(uiHtml.includes('Active Jobs') && uiHtml.includes('/api/status'));

    const signed = await fetch(`http://127.0.0.1:${port}/transcode/stream.m3u8`);
    assert.equal(signed.status, 403);
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});

test('makeSessionKey, scaleBitrate, createProgressParser, burn-in rewrite, vttCache, and escapeHtml', () => {
  const longA = 'a'.repeat(70);
  const longB = 'b'.repeat(70);
  const k1 = makeSessionKey({ itemId: longA, msId: longB, transcodeVideo: true, maxBitrate: '8M' });
  const k2 = makeSessionKey({ itemId: longA, msId: longB, transcodeVideo: true, maxBitrate: '3500k' });
  assert.ok(sanitizeId(k1) && k1.length <= 96);
  assert.notEqual(k1, k2);

  assert.equal(scaleBitrate('8M', 2), '16M');
  assert.equal(scaleBitrate('3500k', 2), '7000k');

  const parser = createProgressParser();
  parser.push('fps=47.');
  parser.push('5\nout_time_ms=8000000\nspeed=1.9');
  const finalState = parser.push('2x\n');
  assert.deepEqual(finalState, { fps: 47.5, outSeconds: 8, speed: '1.92x' });

  const burnRewritten = rewritePlaybackInfoForBrowser(
    { MediaSources: [{ Id: 'ms1', SupportsDirectPlay: true, SupportsTranscoding: false, MediaStreams: [] }] },
    {
      itemId: 'item1',
      transcodeVideo: false,
      transcodeAudio: false,
      requestedAudioIndex: 2,
      requestedSubtitleIndex: 4,
      subtitles: [
        { index: 3, codec: 'subrip', isBitmap: false, language: 'eng', title: 'English', isDefault: true, isForced: false },
        { index: 4, codec: 'hdmv_pgs_subtitle', isBitmap: true, language: 'eng', title: 'PGS', isDefault: false, isForced: false },
      ],
    }
  );
  assert.equal(burnRewritten.MediaSources[0].SupportsTranscoding, true);
  assert.ok(burnRewritten.MediaSources[0].TranscodingUrl.includes('&v=1'));
  assert.ok(burnRewritten.MediaSources[0].TranscodingUrl.includes('&aidx=2'));
  assert.ok(burnRewritten.MediaSources[0].TranscodingUrl.includes('&sidx=4'));

  setCachedVtt('item1:ms1:3', 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n');
  assert.ok(getCachedVtt('item1:ms1:3').includes('WEBVTT'));
  assert.equal(escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
});

test('parseJellyfinRoutePrefix handles profile-scoped /jellyfin/<uuid>/<enc>/ URLs and MediaStreams fallback', () => {
  const pb1 = parseJellyfinRoutePrefix('/jellyfin/Items/ep1/PlaybackInfo');
  assert.deepEqual(pb1, { kind: 'playbackInfo', prefix: '/jellyfin', itemId: 'ep1' });

  const pb2 = parseJellyfinRoutePrefix('/jellyfin/abc-uuid/enc-pw/Items/ep2/PlaybackInfo');
  assert.deepEqual(pb2, { kind: 'playbackInfo', prefix: '/jellyfin/abc-uuid/enc-pw', itemId: 'ep2' });

  const tc = parseJellyfinRoutePrefix('/jellyfin/abc-uuid/enc-pw/Videos/ep2/transcode/master.m3u8');
  assert.deepEqual(tc, { kind: 'transcode', prefix: '/jellyfin/abc-uuid/enc-pw', itemId: 'ep2', tail: 'master.m3u8' });

  const fallback = analyzePlaybackInfoMediaStreams({
    RunTimeTicks: 36000000000,
    MediaStreams: [
      { Type: 'Video', Index: 0, Codec: 'hevc', VideoRange: 'HDR' },
      { Type: 'Audio', Index: 1, Codec: 'eac3', Language: 'eng', IsDefault: true },
    ],
  });
  assert.equal(fallback.transcodeVideo, true);
  assert.equal(fallback.transcodeAudio, true);
  assert.equal(fallback.hdr, true);
  assert.equal(fallback.durationSeconds, 3600);

  const prefixed = rewritePlaybackInfoForBrowser(
    { MediaSources: [{ Id: 'ms2', SupportsDirectPlay: true, SupportsTranscoding: false, MediaStreams: [] }] },
    { itemId: 'ep2', routePrefix: '/jellyfin/abc-uuid/enc-pw', transcodeVideo: true, transcodeAudio: true }
  );
  assert.ok(prefixed.MediaSources[0].TranscodingUrl.startsWith('/jellyfin/abc-uuid/enc-pw/Videos/ep2/transcode/master.m3u8'));
});

test('Automatic DeviceProfile TV negotiation, local-decoder passthrough, and AC3 5.1 surround remux work together', () => {
  // Local-decoder apps (Infuse, Kodi, Jellyfin Media Player, Swiftfin) stay untouched automatically
  for (const appUa of ['Infuse/7.7', 'Kodi/21.0', 'JellyfinMediaPlayer/1.11.1', 'Swiftfin/1.2', 'mpv/0.38']) {
    const p = evaluateDeviceProfile({ DirectPlayProfiles: [{ VideoCodec: 'h264', AudioCodec: 'aac' }] }, appUa);
    assert.equal(p.passthrough, true, appUa);
    assert.equal(p.source, 'local-decoder', appUa);
  }

  // Automatic DeviceProfile negotiation: TV supports HEVC + AC3/EAC3/AAC (no DTS/TrueHD)
  const tvProfile = { DirectPlayProfiles: [{ VideoCodec: 'h264,hevc', AudioCodec: 'aac,ac3,eac3' }] };
  const tvPolicy = evaluateDeviceProfile(tvProfile, 'JellyfinRoku/3.1');
  assert.equal(tvPolicy.passthrough, false);
  assert.equal(tvPolicy.allowHevc, true);
  assert.equal(tvPolicy.audioTarget, 'ac3');
  assert.equal(tvPolicy.audioChannels, 6);

  const probe = {
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'hevc', pix_fmt: 'yuv420p10le' },
      { index: 1, codec_type: 'audio', codec_name: 'truehd', tags: { language: 'eng' } },
    ],
  };
  const tvAnalysis = analyzeStreams(probe, tvPolicy);
  assert.equal(tvAnalysis.transcodeVideo, false);
  assert.equal(tvAnalysis.transcodeAudio, true);

  const ac3Args = buildFfmpegArgs({
    inputUrl: 'http://aiostreams:3000/jellyfin/Videos/x/stream',
    transcodeVideo: false,
    transcodeAudio: true,
    audioCodec: 'ac3',
    audioChannels: 6,
    outputDir: '/tmp/tc/tv1',
  });
  assert.ok(ac3Args.includes('ac3') && ac3Args.includes('384k') && ac3Args[ac3Args.indexOf('-ac') + 1] === '6');

  const kAac = makeSessionKey({ itemId: 'ep1', msId: 'ms1', transcodeAudio: true, audioCodec: 'aac', audioChannels: 2 });
  const kAc3 = makeSessionKey({ itemId: 'ep1', msId: 'ms1', transcodeAudio: true, audioCodec: 'ac3', audioChannels: 6 });
  assert.notEqual(kAac, kAc3);
});

test('v1.5.0 adds hvc1 tag for copied HEVC, height-aware ABR 720p rung, and transcode reason labels', () => {
  const hevcCopy = buildFfmpegArgs({
    inputUrl: 'http://aiostreams:3000/jellyfin/Videos/x/stream',
    transcodeVideo: false,
    transcodeAudio: true,
    videoCodec: 'hevc',
    audioCodec: 'ac3',
    audioChannels: 6,
    outputDir: '/tmp/tc/hvc1',
  });
  assert.ok(hevcCopy.includes('-tag:v') && hevcCopy[hevcCopy.indexOf('-tag:v') + 1] === 'hvc1');

  const master720 = buildMasterPlaylist({ querySuffix: 'MediaSourceId=ms1&v=1&a=1', transcodeVideo: true, maxHeight: 0, sourceHeight: 720 });
  assert.equal(master720.includes('RESOLUTION=1280x720'), false);

  const master2160 = buildMasterPlaylist({ querySuffix: 'MediaSourceId=ms1&v=1&a=1', transcodeVideo: true, maxHeight: 0, sourceHeight: 2160 });
  assert.equal(master2160.includes('RESOLUTION=1280x720'), true);

  assert.equal(
    buildTranscodeReason({ videoCodec: 'hevc', audioCodec: 'eac3', transcodeVideo: true, transcodeAudio: true, audioTarget: 'aac', hdr: true }),
    'hevc hdr → h264 sdr · eac3 → aac'
  );
  assert.equal(
    buildTranscodeReason({ videoCodec: 'hevc', audioCodec: 'dts', transcodeVideo: false, transcodeAudio: true, audioTarget: 'ac3', audioChannels: 6 }),
    'dts → ac3 5.1'
  );
});

test('v1.6.0 forwards auth headers to ffmpeg, isolates multi-source rewrites, and detects DOVI HDR metadata', () => {
  const withHeaders = buildFfmpegArgs({
    inputUrl: 'http://aiostreams:3000/jellyfin/Videos/x/stream',
    authHeaderLines: 'X-Emby-Token: secret123',
    transcodeVideo: false,
    transcodeAudio: true,
    outputDir: '/tmp/tc/auth1',
  });
  const hIdx = withHeaders.indexOf('-headers');
  assert.ok(hIdx >= 0 && withHeaders[hIdx + 1] === 'X-Emby-Token: secret123\r\n');
  assert.ok(hIdx < withHeaders.indexOf('-i'));

  const localNoHeaders = buildFfmpegArgs({
    inputUrl: '/tmp/local.mkv',
    authHeaderLines: 'X-Emby-Token: secret123',
    transcodeVideo: false,
    transcodeAudio: true,
    outputDir: '/tmp/tc/auth2',
  });
  assert.equal(localNoHeaders.includes('-headers'), false);

  const dovi = analyzePlaybackInfoMediaStreams({
    RunTimeTicks: 18000000000,
    MediaStreams: [
      { Type: 'Video', Index: 0, Codec: 'hevc', VideoRangeType: 'DOVI' },
      { Type: 'Audio', Index: 1, Codec: 'eac3', Language: 'eng', IsDefault: true },
    ],
  });
  assert.equal(dovi.hdr, true);
  assert.equal(dovi.transcodeVideo, true);
  assert.equal(dovi.transcodeAudio, true);

  const multiPayload = {
    MediaSources: [
      {
        Id: 'ms_hdr',
        SupportsDirectPlay: true,
        SupportsTranscoding: false,
        RunTimeTicks: 36000000000,
        MediaStreams: [
          { Type: 'Video', Index: 0, Codec: 'hevc', VideoRange: 'HDR' },
          { Type: 'Audio', Index: 1, Codec: 'eac3', Language: 'eng' },
        ],
      },
      {
        Id: 'ms_sdr',
        SupportsDirectPlay: true,
        SupportsTranscoding: false,
        RunTimeTicks: 12000000000,
        MediaStreams: [
          { Type: 'Video', Index: 0, Codec: 'h264', VideoRange: 'SDR' },
          { Type: 'Audio', Index: 1, Codec: 'aac', Language: 'eng' },
        ],
      },
    ],
  };
  const multiRewritten = rewritePlaybackInfoForBrowser(multiPayload, {
    itemId: 'ep9',
    transcodeVideo: true,
    transcodeAudio: true,
    videoCodec: 'hevc',
    sourceAudioCodec: 'eac3',
    durationSeconds: 3600,
    hdr: true,
    targetMsId: 'ms_hdr',
    policyOpts: { allowHevc: false, allow10Bit: false, audioTarget: 'aac', audioChannels: 2 },
  });
  assert.equal(multiRewritten.MediaSources[0].SupportsTranscoding, true);
  assert.ok(multiRewritten.MediaSources[0].TranscodingUrl.includes('hdr=1'));
  assert.equal(multiRewritten.MediaSources[1].SupportsDirectPlay, true);
  assert.equal(multiRewritten.MediaSources[1].SupportsTranscoding, false);
});

test('v1.6.1 passes through AIOStreams Desktop via Authorization Client header and redacts secrets in logs', () => {
  const electronUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const desktopAuth = 'MediaBrowser Client="AIOStreams Desktop", Device="WIND", DeviceId="abc", Version="0.33.0", Token="secret-tok-value"';
  const webAuth = 'MediaBrowser Client="AIOStreams Web", Device="Chrome", DeviceId="xyz", Version="0.33.0", Token="web-tok"';

  assert.equal(extractClientName(desktopAuth), 'AIOStreams Desktop');
  const desktopPolicy = evaluateDeviceProfile(null, electronUa, desktopAuth);
  assert.equal(desktopPolicy.passthrough, true);
  assert.equal(desktopPolicy.source, 'local-decoder');

  // Web clients still get browser transcoding even with the same Electron/Chrome UA
  const webPolicy = evaluateDeviceProfile(null, electronUa, webAuth);
  assert.equal(webPolicy.passthrough, false);
  assert.equal(webPolicy.source, 'browser');

  const leaked = 'ffprobe -headers authorization: MediaBrowser Client="X", Token="super-secret" http://aiostreams:3000/stream?api_key=mykey123';
  const cleaned = redactSensitiveText(leaked);
  assert.equal(cleaned.includes('super-secret'), false);
  assert.equal(cleaned.includes('mykey123'), false);
  assert.ok(cleaned.includes('[REDACTED]'));
});

test('v1.7.0 blocks private/local IPs in image redirect SSRF guard', () => {
  assert.equal(isPrivateOrLocalIp('127.0.0.1'), true);
  assert.equal(isPrivateOrLocalIp('192.168.1.79'), true);
  assert.equal(isPrivateOrLocalIp('10.0.0.5'), true);
  assert.equal(isPrivateOrLocalIp('172.16.0.1'), true);
  assert.equal(isPrivateOrLocalIp('169.254.169.254'), true);
  assert.equal(isPrivateOrLocalIp('::1'), true);
  assert.equal(isPrivateOrLocalIp('fe80::1'), true);
  assert.equal(isPrivateOrLocalIp('::ffff:192.168.1.79'), true);
  assert.equal(isPrivateOrLocalIp('104.26.10.228'), false);
  assert.equal(typeof rewritePosterUrlsInJson, 'function');
});

test('v1.8.0 smart eviction prefers exited and same-source ABR variants over other viewers', () => {
  const s = new Map([
    ['other_user', { itemId: 'movieB', msId: 'msB', lastAccess: 100, exited: false, fatalExit: false }],
    ['same_variant', { itemId: 'movieA', msId: 'msA', lastAccess: 500, exited: false, fatalExit: false }],
  ]);
  assert.equal(chooseEvictionKey(s.entries(), { itemId: 'movieA', msId: 'msA' }), 'same_variant');

  s.set('dead_job', { itemId: 'movieC', msId: 'msC', lastAccess: 999, exited: true, fatalExit: true });
  assert.equal(chooseEvictionKey(s.entries(), { itemId: 'movieA', msId: 'msA' }), 'dead_job');

  // Unrelated incoming stream evicts oldest active
  s.delete('dead_job');
  assert.equal(chooseEvictionKey(s.entries(), { itemId: 'movieD', msId: 'msD' }), 'other_user');
});

test('v1.8.0 supports DRI device selection, hwaccel decode, seek alignment, and dynaudnorm', () => {
  assert.equal(resolveDriDevice('/dev/dri/renderD129'), '/dev/dri/renderD129');
  assert.equal(resolveDriDevice('/etc/passwd'), '/dev/dri/renderD128');

  const vaapiNonHdr = buildFfmpegArgs({
    inputUrl: 'http://aiostreams:3000/stream',
    startSeconds: 60,
    transcodeVideo: true,
    transcodeAudio: true,
    encoderMode: 'vaapi',
    driDevice: '/dev/dri/renderD129',
    normalizeAudio: true,
    hdr: false,
    outputDir: '/tmp/tc/va1',
  });
  assert.ok(vaapiNonHdr.includes('-hwaccel') && vaapiNonHdr[vaapiNonHdr.indexOf('-hwaccel') + 1] === 'vaapi');
  assert.ok(vaapiNonHdr.includes('-hwaccel_device') && vaapiNonHdr[vaapiNonHdr.indexOf('-hwaccel_device') + 1] === '/dev/dri/renderD129');
  assert.ok(vaapiNonHdr.includes('-vaapi_device') && vaapiNonHdr[vaapiNonHdr.indexOf('-vaapi_device') + 1] === '/dev/dri/renderD129');
  assert.ok(vaapiNonHdr.includes('-avoid_negative_ts') && vaapiNonHdr[vaapiNonHdr.indexOf('-avoid_negative_ts') + 1] === 'make_zero');
  assert.ok(vaapiNonHdr.includes('-af') && vaapiNonHdr[vaapiNonHdr.indexOf('-af') + 1].includes('dynaudnorm'));

  // HDR tone-map skips -hwaccel so zscale software filter works cleanly
  const vaapiHdr = buildFfmpegArgs({
    inputUrl: 'http://aiostreams:3000/stream',
    transcodeVideo: true,
    transcodeAudio: true,
    encoderMode: 'vaapi',
    hdr: true,
    outputDir: '/tmp/tc/va2',
  });
  assert.equal(vaapiHdr.includes('-hwaccel'), false);
});

test('v1.8.0 rewrites escaped JSON poster URLs, tracks decision ring buffer, and guards admin endpoints', async () => {
  const req = { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'stream.example.com' } };
  const metaUrl = new URL('http://aiometadata:4005');
  const escaped = '{"poster":"http:\\/\\/192.168.1.79:4005\\/poster\\/abc.png"}';
  assert.equal(
    rewritePosterUrlsInJson(escaped, req, metaUrl),
    '{"poster":"https:\\/\\/stream.example.com\\/poster\\/abc.png"}'
  );
  assert.equal(shouldRewriteJsonPath('/jellyfin/Items/123'), true);
  assert.equal(shouldRewriteJsonPath('/stremio/u/local/catalog/movie/top.json'), true);
  assert.equal(shouldRewriteJsonPath('/stremio/u/local/configure'), false);
  assert.equal(shouldRewriteJsonPath('/jellyfin/Videos/1/stream?Static=true'), false);

  const log = createDecisionLog(2);
  log.push({ itemId: '1', action: 'passthrough' });
  log.push({ itemId: '2', action: 'rewrite' });
  log.push({ itemId: '3', action: 'rewrite' });
  assert.deepEqual(log.list().map((x) => x.itemId), ['3', '2']);

  const app = createAppServer();
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  try {
    // Missing CSRF header -> 403
    assert.equal((await fetch(`${base}/api/cache/clear`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(`${base}/api/jobs/nonexistent/kill`, { method: 'POST' })).status, 403);
    // With header -> 200 / 404
    const cleared = await fetch(`${base}/api/cache/clear`, { method: 'POST', headers: { 'X-Transcoder-Action': '1' } });
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).ok, true);
    assert.equal((await fetch(`${base}/api/jobs/nonexistent/kill`, { method: 'POST', headers: { 'X-Transcoder-Action': '1' } })).status, 404);
    // DELETE ActiveEncodings returns 204
    assert.equal((await fetch(`${base}/jellyfin/Videos/ActiveEncodings?MediaSourceId=ms1`, { method: 'DELETE' })).status, 204);
    // Dashboard contains new controls and decision log table
    const ui = await (await fetch(`${base}/transcoder/ui`)).text();
    assert.ok(ui.includes('Clear Cache') && ui.includes('Recent PlaybackInfo Decisions'));
  } finally {
    clearAllCaches();
    cleanupOrphanCacheDirs();
    await new Promise((r) => app.close(r));
  }
});
