'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { detectEncoderMode } = require('../src/gpu_probe.js');
const {
  analyzeStreams,
  browserSupportsHevc,
  buildFfmpegArgs,
  buildVodPlaylist,
  extractSubtitleStreams,
  isBrowserUserAgent,
  isHdrStream,
  needsAudioTranscode,
  needsVideoTranscode,
  rewritePlaybackInfoForBrowser,
  sanitizeId,
  selectBestAudioStream,
  signStreamToken,
  verifyStreamToken,
} = require('../src/codec_policy.js');
const { createAppServer } = require('../src/server.js');

test('isBrowserUserAgent and browserSupportsHevc handle Chrome, Safari, and native apps', () => {
  assert.equal(isBrowserUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36'), true);
  assert.equal(isBrowserUserAgent('JellyfinMediaPlayer/1.11.1'), false);
  assert.equal(browserSupportsHevc({ DirectPlayProfiles: [{ VideoCodec: 'h264,hevc' }] }, 'Chrome'), true);
  assert.equal(browserSupportsHevc(null, 'Mozilla/5.0 (Macintosh) Version/17.0 Safari/605.1.15'), true);
  assert.equal(browserSupportsHevc(null, 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36'), false);
});

test('selectBestAudioStream, extractSubtitleStreams, and isHdrStream analyze media accurately', () => {
  const probe = {
    format: { duration: '5400.5' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'hevc', pix_fmt: 'yuv420p10le', color_transfer: 'smpte2084' },
      { index: 1, codec_type: 'audio', codec_name: 'eac3', tags: { language: 'eng' } },
      { index: 2, codec_type: 'audio', codec_name: 'aac', tags: { language: 'eng' } },
      { index: 3, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng', title: 'English' }, disposition: { default: 1 } },
      { index: 4, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng' } },
    ],
  };
  const res = analyzeStreams(probe, { preferredLangs: ['eng', 'en'], allowHevc: false });
  assert.equal(res.hdr, true);
  assert.equal(res.transcodeVideo, true);
  assert.equal(res.transcodeAudio, false);
  assert.equal(res.audioIndex, 2);
  assert.equal(res.subtitles.length, 1);
  assert.equal(res.subtitles[0].index, 3);
  assert.equal(isHdrStream(probe.streams[0]), true);
  assert.equal(needsVideoTranscode(probe.streams[0], { allowHevc: true }), false);
  assert.equal(needsAudioTranscode(probe.streams[1]), true);
  assert.equal(selectBestAudioStream([probe.streams[1]], ['eng']).index, 1);
  assert.equal(extractSubtitleStreams(probe.streams).length, 1);
});

test('buildFfmpegArgs supports HDR tone-map, scaling, bitrate cap, and multi-GPU modes', () => {
  const cpuHdr = buildFfmpegArgs({
    inputUrl: 'http://aiostreams:3000/jellyfin/Videos/x/stream',
    startSeconds: 120,
    startNumber: 30,
    audioStreamIndex: 2,
    transcodeVideo: true,
    transcodeAudio: true,
    encoderMode: 'libx264',
    hdr: true,
    maxBitrate: '8M',
    maxHeight: 1080,
    outputDir: '/tmp/tc/s1',
  });
  assert.ok(cpuHdr.includes('-ss') && cpuHdr[cpuHdr.indexOf('-ss') + 1] === '120');
  assert.ok(cpuHdr.includes('-output_ts_offset'));
  assert.ok(cpuHdr.includes('-maxrate') && cpuHdr[cpuHdr.indexOf('-maxrate') + 1] === '8M');
  assert.ok(cpuHdr.some((a) => a.includes('tonemap=tonemap=hable') && a.includes('1080')));

  const nvenc = buildFfmpegArgs({
    inputUrl: 'http://aiostreams:3000/jellyfin/Videos/x/stream',
    transcodeVideo: true,
    transcodeAudio: false,
    encoderMode: 'nvenc',
    outputDir: '/tmp/tc/s2',
  });
  assert.ok(nvenc.includes('h264_nvenc'));
  assert.ok(nvenc.includes('-c:a') && nvenc[nvenc.indexOf('-c:a') + 1] === 'copy');
});

test('buildVodPlaylist and rewritePlaybackInfoForBrowser emit VOD HLS and external VTT subtitles', () => {
  const m3u8 = buildVodPlaylist(10.5, 'MediaSourceId=ms1', 4);
  assert.ok(m3u8.includes('#EXT-X-PLAYLIST-TYPE:VOD'));
  assert.ok(m3u8.includes('#EXTINF:2.500,\nseg_00002.ts?MediaSourceId=ms1'));

  const rewritten = rewritePlaybackInfoForBrowser(
    { MediaSources: [{ Id: 'ms1', SupportsDirectPlay: true, SupportsTranscoding: false, MediaStreams: [] }] },
    {
      itemId: 'item1',
      transcodeVideo: true,
      transcodeAudio: true,
      durationSeconds: 3600,
      audioIndex: 2,
      hdr: true,
      subtitles: [{ index: 3, language: 'eng', title: 'English', isDefault: true, isForced: false }],
      apiKey: 'tok',
    }
  );
  assert.equal(rewritten.MediaSources[0].SupportsTranscoding, true);
  assert.ok(rewritten.MediaSources[0].TranscodingUrl.includes('hdr=1'));
  const vtt = rewritten.MediaSources[0].MediaStreams.find((s) => s.Type === 'Subtitle');
  assert.equal(vtt.Codec, 'vtt');
  assert.ok(vtt.DeliveryUrl.includes('sub_3.vtt'));
});

test('signStreamToken and verifyStreamToken enforce HMAC, expiry, and HTTP URLs', () => {
  const secret = 'test-secret-123';
  const tok = signStreamToken({ url: 'https://cdn.example/video.mkv', v: 1, exp: Date.now() + 60000 }, secret);
  assert.equal(verifyStreamToken(tok, secret).url, 'https://cdn.example/video.mkv');
  assert.equal(verifyStreamToken(tok + 'x', secret), null);
  const expired = signStreamToken({ url: 'https://cdn.example/video.mkv', exp: 1000 }, secret);
  assert.equal(verifyStreamToken(expired, secret, 2000), null);
  const badUrl = signStreamToken({ url: 'file:///etc/passwd', exp: Date.now() + 60000 }, secret);
  assert.equal(verifyStreamToken(badUrl, secret), null);
  assert.equal(sanitizeId('../etc'), null);
  assert.equal(detectEncoderMode('none'), 'libx264');
});

test('HTTP server exposes /health, /transcoder/ui, and proxies upstream cleanly', async () => {
  const app = createAppServer();
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const port = app.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.service, 'aio-transcoder');

    const ui = await fetch(`http://127.0.0.1:${port}/transcoder/ui`);
    assert.equal(ui.status, 200);

    const signed = await fetch(`http://127.0.0.1:${port}/transcode/stream.m3u8`);
    assert.equal(signed.status, 403);
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});
