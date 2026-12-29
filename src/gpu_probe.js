'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const CANDIDATE_MODES = ['nvenc', 'qsv', 'vaapi'];

function testEncoder(mode) {
  const args = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.1'];
  if (mode === 'nvenc') {
    if (!fs.existsSync('/dev/nvidia0') && !fs.existsSync('/dev/nvidiactl')) return false;
    args.push('-c:v', 'h264_nvenc', '-f', 'null', '-');
  } else if (mode === 'qsv') {
    if (!fs.existsSync('/dev/dri/renderD128')) return false;
    args.push('-init_hw_device', 'qsv=hw', '-filter_hw_device', 'hw', '-vf', 'format=nv12,hwupload=extra_hw_frames=16', '-c:v', 'h264_qsv', '-f', 'null', '-');
  } else if (mode === 'vaapi') {
    if (!fs.existsSync('/dev/dri/renderD128')) return false;
    args.push('-vaapi_device', '/dev/dri/renderD128', '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-f', 'null', '-');
  } else {
    return false;
  }
  try {
    execFileSync('ffmpeg', args, { timeout: 4000, stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

function detectEncoderMode(requested = process.env.TRANSCODER_HWACCEL || 'auto') {
  const mode = String(requested || 'auto').trim().toLowerCase();
  if (mode === 'none' || mode === 'cpu' || mode === 'libx264') {
    return 'libx264';
  }
  if (CANDIDATE_MODES.includes(mode)) {
    return testEncoder(mode) ? mode : 'libx264';
  }
  for (const candidate of CANDIDATE_MODES) {
    if (testEncoder(candidate)) return candidate;
  }
  return 'libx264';
}

module.exports = {
  CANDIDATE_MODES,
  detectEncoderMode,
};
