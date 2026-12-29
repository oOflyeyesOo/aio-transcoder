'use strict';

const crypto = require('node:crypto');

const BROWSER_SAFE_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
const BROWSER_SAFE_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1']);
const TEXT_SUBTITLE_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
const BITMAP_SUBTITLE_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle']);
const NATIVE_CLIENT_RE = /(jellyfin|infuse|kodi|mpv|vlc|stremio|okhttp|lavf|dalvik|cfnetwork|exoplayer)/i;
const LOCAL_DECODER_CLIENT_RE = /(aiostreams\s*desktop|infuse|kodi|mpv|vlc|stremio|jellyfin\s*media\s*player|jellyfinmediaplayer|swiftfin|vidhub|nplayer|senplayer|outplayer|nova|lavf)/i;
const BROWSER_UA_RE = /(mozilla\/.*(chrome|firefox|safari|edg|opr))/i;
const SEGMENT_DURATION = 4;

function normalizeCodecAlias(codec) {
  const c = String(codec || '').trim().toLowerCase();
  if (c === 'h265') return 'hevc';
  if (c === 'h.264' || c === 'avc' || c === 'avc1') return 'h264';
  if (c === 'dd' || c === 'dolby' || c === 'a52') return 'ac3';
  if (c === 'dd+' || c === 'ddp' || c === 'ec-3') return 'eac3';
  if (c === 'dca' || c === 'dts-hd' || c === 'dtshd') return 'dts';
  return c;
}

function extractClientName(authHeader) {
  if (!authHeader || typeof authHeader !== 'string') return '';
  const m = authHeader.match(/\bClient="([^"]+)"/i) || authHeader.match(/\bClient=([^,\s]+)/i);
  return m ? m[1].trim() : '';
}

function evaluateDeviceProfile(deviceProfile, ua, authHeader = '') {
  const clientName = extractClientName(authHeader);

  // Players that bundle their own FFmpeg/libmpv/native decoders (including
  // Electron-based desktop apps whose UA looks like Chromium) handle codecs
  // locally. Check the Jellyfin Authorization Client name before UA.
  if ((clientName && LOCAL_DECODER_CLIENT_RE.test(clientName)) || (ua && LOCAL_DECODER_CLIENT_RE.test(ua))) {
    return { passthrough: true, source: 'local-decoder', client: clientName || undefined };
  }

  if (isBrowserUserAgent(ua)) {
    const allowHevc = browserSupportsHevc(deviceProfile, ua);
    return {
      name: 'browser',
      passthrough: false,
      allowHevc,
      allow10Bit: false,
      allowedVideo: BROWSER_SAFE_VIDEO,
      allowedAudio: BROWSER_SAFE_AUDIO,
      audioTarget: 'aac',
      audioChannels: 2,
      maxHeight: 0,
      source: 'browser',
    };
  }

  const dpList = Array.isArray(deviceProfile?.DirectPlayProfiles) ? deviceProfile.DirectPlayProfiles : [];
  if (!dpList.length) {
    return { passthrough: true, source: 'native-no-profile' };
  }

  const allowedVideo = new Set();
  const allowedAudio = new Set();
  let hasVideoProfile = false;
  let hasAudioProfile = false;
  let wildcardVideo = false;
  let wildcardAudio = false;

  for (const p of dpList) {
    const vRaw = String(p?.VideoCodec || '').trim();
    const aRaw = String(p?.AudioCodec || '').trim();
    if (vRaw) {
      hasVideoProfile = true;
      for (const tok of vRaw.split(',')) {
        const c = normalizeCodecAlias(tok);
        if (!c || c === '*') wildcardVideo = true;
        else allowedVideo.add(c);
      }
    }
    if (aRaw) {
      hasAudioProfile = true;
      for (const tok of aRaw.split(',')) {
        const c = normalizeCodecAlias(tok);
        if (!c || c === '*') wildcardAudio = true;
        else allowedAudio.add(c);
      }
    }
  }

  if ((!hasVideoProfile || wildcardVideo) && (!hasAudioProfile || wildcardAudio)) {
    return { passthrough: true, source: 'deviceProfile-open' };
  }

  const allowHevc = wildcardVideo || !hasVideoProfile || allowedVideo.has('hevc');
  const audioTarget = (!wildcardAudio && hasAudioProfile && allowedAudio.has('ac3')) ? 'ac3' : 'aac';
  const audioChannels = audioTarget === 'ac3' ? 6 : 2;
  const maxBitrateBps = Number(deviceProfile?.MaxStreamingBitrate || 0) || 0;
  const maxBitrate = maxBitrateBps > 0 && maxBitrateBps < 100000000 ? `${Math.max(1, Math.round(maxBitrateBps / 1000000))}M` : '';

  return {
    name: 'deviceProfile',
    passthrough: false,
    allowHevc,
    allow10Bit: allowHevc,
    allowedVideo: (hasVideoProfile && !wildcardVideo) ? allowedVideo : null,
    allowedAudio: (hasAudioProfile && !wildcardAudio) ? allowedAudio : null,
    audioTarget,
    audioChannels,
    maxHeight: 0,
    maxBitrate,
    source: 'deviceProfile',
  };
}

function isBrowserUserAgent(ua) {
  if (!ua || typeof ua !== 'string') return false;
  if (NATIVE_CLIENT_RE.test(ua)) return false;
  return BROWSER_UA_RE.test(ua);
}

function browserSupportsHevc(deviceProfile, ua) {
  const profiles = Array.isArray(deviceProfile?.DirectPlayProfiles) ? deviceProfile.DirectPlayProfiles : [];
  for (const p of profiles) {
    const codecs = String(p?.VideoCodec || '').toLowerCase().split(',').map((s) => s.trim());
    if (codecs.includes('hevc') || codecs.includes('h265')) return true;
  }
  if (ua && /safari/i.test(ua) && !/chrome|chromium|edg|opr/i.test(ua)) return true;
  return false;
}

function isHdrStream(videoStream) {
  if (!videoStream) return false;
  const transfer = String(videoStream.color_transfer || '').toLowerCase();
  if (transfer === 'smpte2084' || transfer === 'arib-std-b67') return true;
  const sideData = Array.isArray(videoStream.side_data_list) ? videoStream.side_data_list : [];
  return sideData.some((d) => String(d?.side_data_type || '').toLowerCase().includes('dovi'));
}

function needsAudioTranscode(audioStream, { allowedAudio = null } = {}) {
  if (!audioStream || !audioStream.codec_name) return false;
  const codec = normalizeCodecAlias(audioStream.codec_name);
  if (allowedAudio instanceof Set) return !allowedAudio.has(codec);
  return !BROWSER_SAFE_AUDIO.has(codec);
}

function needsVideoTranscode(videoStream, { allowHevc = false, allow10Bit = false, allowedVideo = null, maxHeight = 0 } = {}) {
  if (!videoStream || !videoStream.codec_name) return false;
  const codec = normalizeCodecAlias(videoStream.codec_name);
  if (maxHeight > 0 && Number(videoStream.height || 0) > maxHeight) return true;
  if (allowedVideo instanceof Set) {
    if (!allowedVideo.has(codec)) return true;
  } else if (codec === 'hevc' && allowHevc) {
    return false;
  } else if (!BROWSER_SAFE_VIDEO.has(codec)) {
    return true;
  }
  if (!allow10Bit) {
    const pixFmt = String(videoStream.pix_fmt || '').toLowerCase();
    if (pixFmt.includes('10') || pixFmt.includes('12')) return true;
    const profile = String(videoStream.profile || '').toLowerCase();
    if (profile.includes('10')) return true;
  }
  return false;
}

function normalizeLangList(raw) {
  return String(raw || 'eng,en')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function selectBestAudioStream(audioStreams, preferredLangs = ['eng', 'en'], { allowedAudio = null } = {}) {
  if (!Array.isArray(audioStreams) || !audioStreams.length) return null;
  const langs = Array.isArray(preferredLangs) ? preferredLangs : normalizeLangList(preferredLangs);
  const matchesLang = (s) => {
    const lang = String(s?.tags?.language || '').trim().toLowerCase();
    return Boolean(lang && langs.some((p) => lang === p || lang.startsWith(p)));
  };
  const isSafe = (s) => !needsAudioTranscode(s, { allowedAudio });

  return (
    audioStreams.find((s) => matchesLang(s) && isSafe(s)) ||
    audioStreams.find((s) => matchesLang(s)) ||
    audioStreams.find((s) => isSafe(s)) ||
    audioStreams.find((s) => s?.disposition?.default) ||
    audioStreams[0]
  );
}

function extractSubtitleStreams(streams) {
  if (!Array.isArray(streams)) return [];
  const out = [];
  for (const s of streams) {
    if (!s || s.codec_type !== 'subtitle') continue;
    const codec = String(s.codec_name || '').toLowerCase();
    const isText = TEXT_SUBTITLE_CODECS.has(codec);
    const isBitmap = BITMAP_SUBTITLE_CODECS.has(codec);
    if (!isText && !isBitmap) continue;
    out.push({
      index: s.index,
      codec,
      isBitmap,
      language: s.tags?.language || 'und',
      title: s.tags?.title || s.tags?.language || `Track ${s.index}`,
      isDefault: Boolean(s.disposition?.default),
      isForced: Boolean(s.disposition?.forced),
    });
  }
  return out;
}

function analyzePlaybackInfoMediaStreams(mediaSource, policyOpts = {}) {
  const rawStreams = Array.isArray(mediaSource?.MediaStreams) ? mediaSource.MediaStreams : [];
  if (!rawStreams.length) return null;
  const videoRaw = rawStreams.find((s) => String(s?.Type || '').toLowerCase() === 'video') || null;
  const audioRaws = rawStreams.filter((s) => String(s?.Type || '').toLowerCase() === 'audio');
  if (!videoRaw && !audioRaws.length) return null;
  const fakeStreams = [];
  if (videoRaw) {
    fakeStreams.push({
      index: Number.isInteger(videoRaw.Index) ? videoRaw.Index : 0,
      codec_type: 'video',
      codec_name: videoRaw.Codec || '',
      profile: videoRaw.Profile || '',
      pix_fmt: videoRaw.PixelFormat || (/(hdr|dovi|dolby|\bdv\b)/i.test(String(videoRaw.VideoRangeType || videoRaw.VideoRange || '')) ? 'yuv420p10le' : ''),
      height: Number(videoRaw.Height || 0) || 0,
      color_transfer: /(hdr|dovi|dolby|\bdv\b)/i.test(String(videoRaw.VideoRangeType || videoRaw.VideoRange || '')) ? 'smpte2084' : '',
    });
  }
  for (const a of audioRaws) {
    fakeStreams.push({
      index: Number.isInteger(a.Index) ? a.Index : undefined,
      codec_type: 'audio',
      codec_name: a.Codec || '',
      tags: { language: a.Language || '' },
      disposition: { default: a.IsDefault ? 1 : 0 },
    });
  }
  for (const sub of rawStreams.filter((s) => String(s?.Type || '').toLowerCase() === 'subtitle')) {
    fakeStreams.push({
      index: Number.isInteger(sub.Index) ? sub.Index : undefined,
      codec_type: 'subtitle',
      codec_name: sub.Codec || '',
      tags: { language: sub.Language || '', title: sub.DisplayTitle || sub.Title || '' },
      disposition: { default: sub.IsDefault ? 1 : 0, forced: sub.IsForced ? 1 : 0 },
    });
  }
  const runTicks = Number(mediaSource?.RunTimeTicks || 0);
  const durationSeconds = Number.isFinite(runTicks) && runTicks > 0 ? runTicks / 10000000 : 0;
  return analyzeStreams({ streams: fakeStreams, format: { duration: durationSeconds } }, policyOpts);
}

function parseJellyfinRoutePrefix(pathname) {
  const stopMatch = String(pathname || '').match(/^(\/(?:jellyfin(?:\/[^/]+\/[^/]+)?))\/Videos\/ActiveEncodings$/i)
    || String(pathname || '').match(/^()\/Videos\/ActiveEncodings$/i);
  if (stopMatch) {
    return { kind: 'activeEncodings', prefix: stopMatch[1] || '/jellyfin', itemId: '' };
  }
  const pbMatch = String(pathname || '').match(/^(\/(?:jellyfin(?:\/[^/]+\/[^/]+)?))\/Items\/([^/]+)\/PlaybackInfo$/i)
    || String(pathname || '').match(/^()\/Items\/([^/]+)\/PlaybackInfo$/i);
  if (pbMatch) {
    return { kind: 'playbackInfo', prefix: pbMatch[1] || '/jellyfin', itemId: pbMatch[2] };
  }
  const tcMatch = String(pathname || '').match(/^(\/(?:jellyfin(?:\/[^/]+\/[^/]+)?))\/Videos\/([^/]+)\/transcode\/([^/]+)$/i)
    || String(pathname || '').match(/^()\/Videos\/([^/]+)\/transcode\/([^/]+)$/i);
  if (tcMatch) {
    return { kind: 'transcode', prefix: tcMatch[1] || '/jellyfin', itemId: tcMatch[2], tail: tcMatch[3] };
  }
  return null;
}

function chooseEvictionKey(sessionsIterable, incoming = {}) {
  let exitedKey = null;
  let exitedTime = Infinity;
  let variantKey = null;
  let variantTime = Infinity;
  let oldestKey = null;
  let oldestTime = Infinity;
  const targetItem = String(incoming.itemId || '');
  const targetMs = String(incoming.msId || '');

  for (const [k, s] of sessionsIterable) {
    const t = Number(s?.lastAccess ?? 0);
    if (s?.exited || s?.fatalExit) {
      if (t < exitedTime) {
        exitedTime = t;
        exitedKey = k;
      }
    }
    if (targetItem && targetMs && String(s?.itemId || '') === targetItem && String(s?.msId || '') === targetMs) {
      if (t < variantTime) {
        variantTime = t;
        variantKey = k;
      }
    }
    if (t < oldestTime) {
      oldestTime = t;
      oldestKey = k;
    }
  }
  return exitedKey || variantKey || oldestKey;
}

function analyzeStreams(probeJson, { preferredLangs = ['eng', 'en'], allowHevc = false, allow10Bit = false, allowedVideo = null, allowedAudio = null, maxHeight = 0, audioTarget = 'aac', audioChannels = 2 } = {}) {
  const streams = Array.isArray(probeJson?.streams) ? probeJson.streams : [];
  const video = streams.find((s) => s && s.codec_type === 'video') || null;
  const audioStreams = streams.filter((s) => s && s.codec_type === 'audio');
  const audio = selectBestAudioStream(audioStreams, preferredLangs, { allowedAudio });
  const subtitles = extractSubtitleStreams(streams);
  const durationRaw = Number(probeJson?.format?.duration || video?.duration || 0);
  const durationSeconds = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : 0;
  return {
    videoCodec: video?.codec_name || null,
    videoHeight: Number(video?.height || 0) || 0,
    audioCodec: audio?.codec_name || null,
    audioIndex: Number.isInteger(audio?.index) ? audio.index : null,
    audioLanguage: audio?.tags?.language || null,
    audioTarget,
    audioChannels,
    hdr: isHdrStream(video),
    subtitles,
    durationSeconds,
    transcodeVideo: needsVideoTranscode(video, { allowHevc, allow10Bit, allowedVideo, maxHeight }),
    transcodeAudio: needsAudioTranscode(audio, { allowedAudio }),
  };
}

function sanitizeId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(trimmed) || trimmed.includes('..')) return null;
  return trimmed;
}

function makeSessionKey({
  itemId,
  msId,
  transcodeVideo = false,
  transcodeAudio = true,
  videoCodec = '',
  audioCodec = 'aac',
  audioChannels = 2,
  audioIndex = null,
  burnSubIndex = null,
  hdr = false,
  maxHeight = 0,
  maxBitrate = '',
}) {
  const raw = `${itemId}_${msId}_v${transcodeVideo ? 1 : 0}_a${transcodeAudio ? 1 : 0}_${audioCodec}${audioChannels}_i${audioIndex ?? 'd'}_s${burnSubIndex ?? 'n'}_hdr${hdr ? 1 : 0}_h${maxHeight || 0}_b${String(maxBitrate || 'auto').trim().toLowerCase()}`;
  const clean = sanitizeId(raw);
  if (clean && clean.length <= 96) return clean;
  const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
  return `s_${digest}`;
}

function scaleBitrate(raw, multiplier = 2) {
  const m = String(raw || '').trim().match(/^(\d+)([kKmM])$/);
  if (!m) return '';
  return `${Number(m[1]) * multiplier}${m[2]}`;
}

function buildTranscodeReason({
  videoCodec = '',
  audioCodec = '',
  transcodeVideo = false,
  transcodeAudio = false,
  audioTarget = 'aac',
  audioChannels = 2,
  hdr = false,
  burnSubIndex = null,
}) {
  const parts = [];
  if (transcodeVideo) {
    const srcV = normalizeCodecAlias(videoCodec) || 'video';
    parts.push(`${srcV}${hdr ? ' hdr' : ''} → h264${hdr ? ' sdr' : ''}`);
  } else if (Number.isInteger(burnSubIndex)) {
    parts.push('sub burn-in');
  }
  if (transcodeAudio) {
    const srcA = normalizeCodecAlias(audioCodec) || 'audio';
    const tgtA = String(audioTarget || 'aac').toLowerCase() === 'ac3'
      ? `ac3 ${Math.max(2, Math.min(6, Number(audioChannels) || 6)) >= 6 ? '5.1' : '2.0'}`
      : 'aac';
    parts.push(`${srcA} → ${tgtA}`);
  }
  if (transcodeVideo && Number.isInteger(burnSubIndex)) {
    parts.push('sub burn-in');
  }
  return parts.join(' · ') || 'remux';
}

function buildMasterPlaylist({ querySuffix, transcodeVideo = false, maxHeight = 0, sourceHeight = 0 }) {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-STREAM-INF:BANDWIDTH=8000000,CODECS="avc1.640028,mp4a.40.2"',
    `index.m3u8?${querySuffix}`,
  ];
  const srcAllows720 = !sourceHeight || sourceHeight > 720;
  if (transcodeVideo && (maxHeight === 0 || maxHeight > 720) && srcAllows720) {
    lines.push(
      '#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"',
      `index.m3u8?${querySuffix}&maxh=720&maxbr=3500k`
    );
  }
  lines.push('');
  return lines.join('\n');
}

function buildVodPlaylist(durationSeconds, querySuffix = '', segDuration = SEGMENT_DURATION) {
  const total = Number(durationSeconds);
  if (!Number.isFinite(total) || total <= 0) return null;
  const count = Math.max(1, Math.ceil(total / segDuration));
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${segDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ];
  const qs = querySuffix ? `?${querySuffix}` : '';
  for (let i = 0; i < count; i++) {
    const remaining = total - i * segDuration;
    const dur = i === count - 1 ? Math.max(0.1, Number(remaining.toFixed(3))) : segDuration;
    const num = String(i).padStart(5, '0');
    lines.push(`#EXTINF:${dur.toFixed(3)},`);
    lines.push(`seg_${num}.ts${qs}`);
  }
  lines.push('#EXT-X-ENDLIST', '');
  return lines.join('\n');
}

function buildFfmpegArgs({
  inputUrl,
  authHeaderLines = '',
  startSeconds = 0,
  startNumber = 0,
  audioStreamIndex = null,
  burnSubIndex = null,
  transcodeVideo = false,
  transcodeAudio = true,
  videoCodec = '',
  audioCodec = 'aac',
  audioChannels = 2,
  encoderMode = 'libx264',
  driDevice = '/dev/dri/renderD128',
  normalizeAudio = false,
  hdr = false,
  maxBitrate = '',
  maxHeight = 0,
  outputDir,
  segDuration = SEGMENT_DURATION,
  enableProgress = true,
}) {
  const hasBurnSub = Number.isInteger(burnSubIndex);
  const mustEncodeVideo = transcodeVideo || hasBurnSub;
  const args = ['-hide_banner', '-loglevel', 'warning'];
  if (enableProgress) {
    args.push('-progress', 'pipe:1');
  }
  // Use hardware decoding on non-HDR, non-burn-in GPU transcodes to cut CPU load.
  if (mustEncodeVideo && !hdr && !hasBurnSub) {
    if (encoderMode === 'vaapi') {
      args.push('-hwaccel', 'vaapi', '-hwaccel_device', driDevice);
    } else if (encoderMode === 'qsv') {
      args.push('-hwaccel', 'qsv');
    } else if (encoderMode === 'nvenc') {
      args.push('-hwaccel', 'cuda');
    }
  }
  if (Number.isFinite(startSeconds) && startSeconds > 0) {
    args.push('-ss', String(Math.floor(startSeconds)));
  }
  if (/^https?:\/\//i.test(String(inputUrl || ''))) {
    if (authHeaderLines) {
      args.push('-headers', `${authHeaderLines}\r\n`);
    }
    args.push(
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5'
    );
  }
  args.push('-i', inputUrl);

  if (hasBurnSub) {
    const scalePart = maxHeight > 0 ? `,scale=-2:'min(${Math.floor(maxHeight)},ih)'` : '';
    const hdrPart = hdr ? ',zscale=t=linear:npl=100,format=gbrpf32le,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv' : '';
    args.push(
      '-filter_complex', `[0:v:0][0:${burnSubIndex}]overlay=shortest=1${hdrPart}${scalePart},format=yuv420p[vout]`,
      '-map', '[vout]',
      '-map', Number.isInteger(audioStreamIndex) ? `0:${audioStreamIndex}?` : '0:a:0?'
    );
  } else {
    args.push(
      '-map', '0:v:0?',
      '-map', Number.isInteger(audioStreamIndex) ? `0:${audioStreamIndex}?` : '0:a:0?'
    );
  }

  if (mustEncodeVideo) {
    const scaleFilter = !hasBurnSub && maxHeight > 0 ? `scale=-2:'min(${Math.floor(maxHeight)},ih)'` : null;
    const hdrFilter = hdr ? 'zscale=t=linear:npl=100,format=gbrpf32le,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv' : null;
    if (!hasBurnSub && encoderMode === 'vaapi') {
      const vf = [hdrFilter, 'format=nv12', scaleFilter, 'hwupload'].filter(Boolean).join(',');
      args.push('-vaapi_device', driDevice, '-vf', vf, '-c:v', 'h264_vaapi', '-qp', '22');
    } else if (!hasBurnSub && encoderMode === 'qsv') {
      const vf = [hdrFilter, 'format=nv12', scaleFilter, 'hwupload=extra_hw_frames=16'].filter(Boolean).join(',');
      args.push('-init_hw_device', `qsv=hw:${driDevice}`, '-filter_hw_device', 'hw', '-vf', vf, '-c:v', 'h264_qsv', '-global_quality', '22');
    } else if (!hasBurnSub && encoderMode === 'nvenc') {
      const vf = [hdrFilter, scaleFilter, 'format=yuv420p'].filter(Boolean).join(',');
      if (vf) args.push('-vf', vf);
      args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '22', '-pix_fmt', 'yuv420p');
    } else {
      if (!hasBurnSub) {
        const filters = [hdrFilter, scaleFilter, 'format=yuv420p'].filter(Boolean);
        args.push('-vf', filters.join(','));
      }
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22');
    }
    if (maxBitrate && /^\d+[kKmM]$/.test(String(maxBitrate).trim())) {
      const br = String(maxBitrate).trim();
      const buf = scaleBitrate(br, 2) || br;
      args.push('-maxrate', br, '-bufsize', buf);
    }
  } else {
    args.push('-c:v', 'copy');
    if (normalizeCodecAlias(videoCodec) === 'hevc') {
      args.push('-tag:v', 'hvc1');
    }
  }
  if (transcodeAudio) {
    if (String(audioCodec).toLowerCase() === 'ac3') {
      const ch = Math.max(2, Math.min(6, Number(audioChannels) || 6));
      args.push('-c:a', 'ac3', '-ac', String(ch), '-b:a', ch >= 6 ? '384k' : '192k');
    } else {
      if (normalizeAudio) {
        args.push('-af', 'dynaudnorm=f=150:g=15');
      }
      args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k');
    }
  } else {
    args.push('-c:a', 'copy');
  }
  if (Number.isFinite(startSeconds) && startSeconds > 0) {
    args.push('-avoid_negative_ts', 'make_zero', '-output_ts_offset', String(Math.floor(startSeconds)));
  }
  args.push(
    '-f', 'hls',
    '-hls_time', String(segDuration),
    '-hls_list_size', '0',
    '-start_number', String(Math.max(0, Math.floor(startNumber))),
    '-hls_flags', 'independent_segments+temp_file',
    '-hls_segment_filename', `${outputDir}/seg_%05d.ts`,
    `${outputDir}/index.m3u8`
  );
  return args;
}

function rewritePlaybackInfoForBrowser(
  payload,
  {
    itemId,
    routePrefix = '/jellyfin',
    transcodeVideo,
    transcodeAudio,
    videoCodec = '',
    sourceAudioCodec = '',
    videoHeight = 0,
    audioCodec = 'aac',
    audioChannels = 2,
    maxHeight = 0,
    maxBitrate = '',
    durationSeconds = 0,
    audioIndex = null,
    requestedAudioIndex = null,
    requestedSubtitleIndex = null,
    hdr = false,
    subtitles = [],
    apiKey = '',
    targetMsId = '',
    policyOpts = null,
    preferredLangs = ['eng', 'en'],
  }
) {
  if (!payload || !Array.isArray(payload.MediaSources) || !payload.MediaSources.length) {
    return payload;
  }
  const prefix = String(routePrefix || '/jellyfin').replace(/\/+$/, '');
  const cloned = JSON.parse(JSON.stringify(payload));
  const keyParam = apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : '';
  const applyRewrite = (ms, info) => {
    const msId = sanitizeId(String(ms.Id || itemId)) || itemId;
    const msSubs = Array.isArray(info.subtitles) ? info.subtitles : [];
    const burnSub = Number.isInteger(requestedSubtitleIndex)
      ? msSubs.find((s) => s.index === requestedSubtitleIndex && s.isBitmap)
      : null;
    const effectiveTranscodeVideo = Boolean(info.transcodeVideo || burnSub);
    if (!effectiveTranscodeVideo && !info.transcodeAudio) return;
    const effectiveAudioIndex = Number.isInteger(requestedAudioIndex) ? requestedAudioIndex : info.audioIndex;
    const durParam = info.durationSeconds > 0 ? `&dur=${encodeURIComponent(info.durationSeconds.toFixed(3))}` : '';
    const audParam = Number.isInteger(effectiveAudioIndex) ? `&aidx=${effectiveAudioIndex}` : '';
    const subParam = burnSub ? `&sidx=${burnSub.index}` : '';
    const acodecParam = (info.transcodeAudio && audioCodec && audioCodec !== 'aac') ? `&acodec=${encodeURIComponent(audioCodec)}&ach=${Number(audioChannels) || 2}` : '';
    const vcodecNorm = normalizeCodecAlias(info.videoCodec);
    const vcodecParam = vcodecNorm ? `&vcodec=${encodeURIComponent(vcodecNorm)}` : '';
    const srcAcodecNorm = normalizeCodecAlias(info.sourceAudioCodec);
    const sacodecParam = srcAcodecNorm ? `&sacodec=${encodeURIComponent(srcAcodecNorm)}` : '';
    const vhParam = Number(info.videoHeight) > 0 ? `&vh=${Math.floor(Number(info.videoHeight))}` : '';
    const maxhParam = maxHeight > 0 ? `&maxh=${Math.floor(maxHeight)}` : '';
    const maxbrParam = maxBitrate ? `&maxbr=${encodeURIComponent(maxBitrate)}` : '';
    const hdrParam = info.hdr ? '&hdr=1' : '';
    ms.SupportsDirectPlay = false;
    ms.SupportsDirectStream = false;
    ms.SupportsTranscoding = true;
    ms.TranscodingSubProtocol = 'hls';
    ms.TranscodingContainer = 'ts';
    ms.TranscodingUrl = `${prefix}/Videos/${encodeURIComponent(itemId)}/transcode/master.m3u8?MediaSourceId=${encodeURIComponent(msId)}&v=${effectiveTranscodeVideo ? 1 : 0}&a=${info.transcodeAudio ? 1 : 0}${durParam}${audParam}${subParam}${acodecParam}${vcodecParam}${sacodecParam}${vhParam}${maxhParam}${maxbrParam}${hdrParam}${keyParam}`;
    if (msSubs.length) {
      const existing = Array.isArray(ms.MediaStreams) ? ms.MediaStreams.filter((s) => s.Type !== 'Subtitle') : [];
      for (const sub of msSubs) {
        if (sub.isBitmap) {
          existing.push({
            Type: 'Subtitle',
            Index: sub.index,
            Codec: sub.codec,
            Language: sub.language,
            DisplayTitle: `${sub.title} (Burn-in)`,
            IsDefault: sub.isDefault,
            IsForced: sub.isForced,
            IsExternal: false,
            DeliveryMethod: 'Encode',
          });
        } else {
          existing.push({
            Type: 'Subtitle',
            Index: sub.index,
            Codec: 'vtt',
            Language: sub.language,
            DisplayTitle: sub.title,
            IsDefault: sub.isDefault,
            IsForced: sub.isForced,
            IsExternal: true,
            DeliveryMethod: 'External',
            DeliveryUrl: `${prefix}/Videos/${encodeURIComponent(itemId)}/transcode/sub_${sub.index}.vtt?MediaSourceId=${encodeURIComponent(msId)}${keyParam}`,
          });
        }
      }
      ms.MediaStreams = existing;
    }
  };

  const primaryInfo = {
    transcodeVideo,
    transcodeAudio,
    videoCodec,
    sourceAudioCodec,
    videoHeight,
    durationSeconds,
    audioIndex,
    hdr,
    subtitles,
  };
  const multiSource = cloned.MediaSources.length > 1 && Boolean(targetMsId);
  for (const ms of cloned.MediaSources) {
    const msId = sanitizeId(String(ms.Id || itemId)) || itemId;
    if (!multiSource || msId === targetMsId) {
      applyRewrite(ms, primaryInfo);
    } else if (policyOpts) {
      const own = analyzePlaybackInfoMediaStreams(ms, { preferredLangs, ...policyOpts });
      if (own && (own.transcodeVideo || own.transcodeAudio)) {
        applyRewrite(ms, {
          transcodeVideo: own.transcodeVideo,
          transcodeAudio: own.transcodeAudio,
          videoCodec: own.videoCodec || '',
          sourceAudioCodec: own.audioCodec || '',
          videoHeight: own.videoHeight || 0,
          durationSeconds: own.durationSeconds,
          audioIndex: own.audioIndex,
          hdr: own.hdr,
          subtitles: own.subtitles,
        });
      }
    }
  }
  return cloned;
}

function parseProgressChunk(chunk, prev = {}) {
  const out = { ...prev };
  for (const line of String(chunk || '').split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k === 'speed' && v && v !== 'N/A') out.speed = v;
    else if (k === 'fps' && v && v !== 'N/A') out.fps = Number(v) || out.fps;
    else if (k === 'out_time_ms' && /^\d+$/.test(v)) out.outSeconds = Math.round(Number(v) / 1000000);
  }
  return out;
}

function createProgressParser(initial = {}) {
  let state = { ...initial };
  let remainder = '';
  return {
    push(chunk) {
      const combined = remainder + String(chunk || '');
      const lines = combined.split(/\r?\n/);
      remainder = lines.pop() || '';
      if (lines.length) state = parseProgressChunk(lines.join('\n'), state);
      return state;
    },
    flush() {
      if (remainder) {
        state = parseProgressChunk(remainder, state);
        remainder = '';
      }
      return state;
    },
    getState() {
      return state;
    },
  };
}

function signStreamToken(payloadObj, secret) {
  if (!secret) throw new Error('Signing secret required');
  const body = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyStreamToken(token, secret, nowMs = Date.now()) {
  if (!secret || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.', 2);
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (data.exp && Number(data.exp) < nowMs) return null;
    if (typeof data.url !== 'string' || !/^https?:\/\//i.test(data.url)) return null;
    return data;
  } catch (_) {
    return null;
  }
}

module.exports = {
  SEGMENT_DURATION,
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
  normalizeCodecAlias,
  normalizeLangList,
  parseJellyfinRoutePrefix,
  parseProgressChunk,
  rewritePlaybackInfoForBrowser,
  sanitizeId,
  scaleBitrate,
  selectBestAudioStream,
  signStreamToken,
  verifyStreamToken,
};
