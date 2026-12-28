'use strict';

const crypto = require('node:crypto');

const BROWSER_SAFE_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
const BROWSER_SAFE_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1']);
const TEXT_SUBTITLE_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
const NATIVE_CLIENT_RE = /(jellyfin|infuse|kodi|mpv|vlc|stremio|okhttp|lavf|dalvik|cfnetwork|exoplayer)/i;
const BROWSER_UA_RE = /(mozilla\/.*(chrome|firefox|safari|edg|opr))/i;
const SEGMENT_DURATION = 4;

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

function needsAudioTranscode(audioStream) {
  if (!audioStream || !audioStream.codec_name) return false;
  const codec = String(audioStream.codec_name).toLowerCase();
  return !BROWSER_SAFE_AUDIO.has(codec);
}

function needsVideoTranscode(videoStream, { allowHevc = false } = {}) {
  if (!videoStream || !videoStream.codec_name) return false;
  const codec = String(videoStream.codec_name).toLowerCase();
  if ((codec === 'hevc' || codec === 'h265') && allowHevc) {
    return false;
  }
  if (!BROWSER_SAFE_VIDEO.has(codec)) return true;
  const pixFmt = String(videoStream.pix_fmt || '').toLowerCase();
  if (pixFmt.includes('10') || pixFmt.includes('12')) return true;
  const profile = String(videoStream.profile || '').toLowerCase();
  if (profile.includes('10')) return true;
  return false;
}

function normalizeLangList(raw) {
  return String(raw || 'eng,en')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function selectBestAudioStream(audioStreams, preferredLangs = ['eng', 'en']) {
  if (!Array.isArray(audioStreams) || !audioStreams.length) return null;
  const langs = Array.isArray(preferredLangs) ? preferredLangs : normalizeLangList(preferredLangs);
  const matchesLang = (s) => {
    const lang = String(s?.tags?.language || '').trim().toLowerCase();
    return Boolean(lang && langs.some((p) => lang === p || lang.startsWith(p)));
  };
  const isSafe = (s) => !needsAudioTranscode(s);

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
  return streams
    .filter((s) => s && s.codec_type === 'subtitle' && TEXT_SUBTITLE_CODECS.has(String(s.codec_name || '').toLowerCase()))
    .map((s) => ({
      index: s.index,
      codec: String(s.codec_name || '').toLowerCase(),
      language: s.tags?.language || 'und',
      title: s.tags?.title || s.tags?.language || `Track ${s.index}`,
      isDefault: Boolean(s.disposition?.default),
      isForced: Boolean(s.disposition?.forced),
    }));
}

function analyzeStreams(probeJson, { preferredLangs = ['eng', 'en'], allowHevc = false } = {}) {
  const streams = Array.isArray(probeJson?.streams) ? probeJson.streams : [];
  const video = streams.find((s) => s && s.codec_type === 'video') || null;
  const audioStreams = streams.filter((s) => s && s.codec_type === 'audio');
  const audio = selectBestAudioStream(audioStreams, preferredLangs);
  const subtitles = extractSubtitleStreams(streams);
  const durationRaw = Number(probeJson?.format?.duration || video?.duration || 0);
  const durationSeconds = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : 0;
  return {
    videoCodec: video?.codec_name || null,
    audioCodec: audio?.codec_name || null,
    audioIndex: Number.isInteger(audio?.index) ? audio.index : null,
    audioLanguage: audio?.tags?.language || null,
    hdr: isHdrStream(video),
    subtitles,
    durationSeconds,
    transcodeVideo: needsVideoTranscode(video, { allowHevc }),
    transcodeAudio: needsAudioTranscode(audio),
  };
}

function sanitizeId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(trimmed) || trimmed.includes('..')) return null;
  return trimmed;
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
  startSeconds = 0,
  startNumber = 0,
  audioStreamIndex = null,
  transcodeVideo = false,
  transcodeAudio = true,
  encoderMode = 'libx264',
  hdr = false,
  maxBitrate = '',
  maxHeight = 0,
  outputDir,
  segDuration = SEGMENT_DURATION,
}) {
  const args = ['-hide_banner', '-loglevel', 'warning'];
  if (Number.isFinite(startSeconds) && startSeconds > 0) {
    args.push('-ss', String(Math.floor(startSeconds)));
  }
  args.push(
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-i', inputUrl,
    '-map', '0:v:0?',
    '-map', Number.isInteger(audioStreamIndex) ? `0:${audioStreamIndex}?` : '0:a:0?'
  );
  if (transcodeVideo) {
    const scaleFilter = maxHeight > 0 ? `scale=-2:'min(${Math.floor(maxHeight)},ih)'` : null;
    if (encoderMode === 'vaapi') {
      const vf = ['format=nv12', scaleFilter, 'hwupload'].filter(Boolean).join(',');
      args.push('-vaapi_device', '/dev/dri/renderD128', '-vf', vf, '-c:v', 'h264_vaapi', '-qp', '22');
    } else if (encoderMode === 'qsv') {
      const vf = ['format=nv12', scaleFilter, 'hwupload=extra_hw_frames=16'].filter(Boolean).join(',');
      args.push('-init_hw_device', 'qsv=hw', '-filter_hw_device', 'hw', '-vf', vf, '-c:v', 'h264_qsv', '-global_quality', '22');
    } else if (encoderMode === 'nvenc') {
      if (scaleFilter) args.push('-vf', scaleFilter);
      args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '22', '-pix_fmt', 'yuv420p');
    } else {
      const filters = [];
      if (hdr) {
        filters.push('zscale=t=linear:npl=100,format=gbrpf32le,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv');
      }
      if (scaleFilter) filters.push(scaleFilter);
      filters.push('format=yuv420p');
      args.push('-vf', filters.join(','), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22');
    }
    if (maxBitrate && /^\d+[kKmM]$/.test(String(maxBitrate).trim())) {
      const br = String(maxBitrate).trim();
      args.push('-maxrate', br, '-bufsize', br);
    }
  } else {
    args.push('-c:v', 'copy');
  }
  if (transcodeAudio) {
    args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k');
  } else {
    args.push('-c:a', 'copy');
  }
  if (Number.isFinite(startSeconds) && startSeconds > 0) {
    args.push('-output_ts_offset', String(Math.floor(startSeconds)));
  }
  args.push(
    '-f', 'hls',
    '-hls_time', String(segDuration),
    '-hls_list_size', '0',
    '-start_number', String(Math.max(0, Math.floor(startNumber))),
    '-hls_flags', 'independent_segments',
    '-hls_segment_filename', `${outputDir}/seg_%05d.ts`,
    `${outputDir}/index.m3u8`
  );
  return args;
}

function rewritePlaybackInfoForBrowser(
  payload,
  { itemId, transcodeVideo, transcodeAudio, durationSeconds = 0, audioIndex = null, hdr = false, subtitles = [], apiKey = '' }
) {
  if (!payload || !Array.isArray(payload.MediaSources) || !payload.MediaSources.length) {
    return payload;
  }
  if (!transcodeVideo && !transcodeAudio) {
    return payload;
  }
  const cloned = JSON.parse(JSON.stringify(payload));
  const keyParam = apiKey ? `&api_key=${encodeURIComponent(apiKey)}` : '';
  const durParam = durationSeconds > 0 ? `&dur=${encodeURIComponent(durationSeconds.toFixed(3))}` : '';
  const audParam = Number.isInteger(audioIndex) ? `&aidx=${audioIndex}` : '';
  const hdrParam = hdr ? '&hdr=1' : '';
  for (const ms of cloned.MediaSources) {
    const msId = sanitizeId(String(ms.Id || itemId)) || itemId;
    ms.SupportsDirectPlay = false;
    ms.SupportsDirectStream = false;
    ms.SupportsTranscoding = true;
    ms.TranscodingSubProtocol = 'hls';
    ms.TranscodingContainer = 'ts';
    ms.TranscodingUrl = `/jellyfin/Videos/${encodeURIComponent(itemId)}/transcode/master.m3u8?MediaSourceId=${encodeURIComponent(msId)}&v=${transcodeVideo ? 1 : 0}&a=${transcodeAudio ? 1 : 0}${durParam}${audParam}${hdrParam}${keyParam}`;
    if (Array.isArray(subtitles) && subtitles.length) {
      const existing = Array.isArray(ms.MediaStreams) ? ms.MediaStreams.filter((s) => s.Type !== 'Subtitle') : [];
      for (const sub of subtitles) {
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
          DeliveryUrl: `/jellyfin/Videos/${encodeURIComponent(itemId)}/transcode/sub_${sub.index}.vtt?MediaSourceId=${encodeURIComponent(msId)}${keyParam}`,
        });
      }
      ms.MediaStreams = existing;
    }
  }
  return cloned;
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
  analyzeStreams,
  browserSupportsHevc,
  buildFfmpegArgs,
  buildVodPlaylist,
  extractSubtitleStreams,
  isBrowserUserAgent,
  isHdrStream,
  needsAudioTranscode,
  needsVideoTranscode,
  normalizeLangList,
  rewritePlaybackInfoForBrowser,
  sanitizeId,
  selectBestAudioStream,
  signStreamToken,
  verifyStreamToken,
};
