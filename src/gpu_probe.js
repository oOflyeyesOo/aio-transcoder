'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const CANDIDATE_MODES = ['nvenc', 'qsv', 'vaapi'];

function resolveDriDevice(raw = process.env.TRANSCODER_DRI_DEVICE || '/dev/dri/renderD128') {
  const val = String(raw || '').trim();
  if (/^\/dev\/dri\/renderD\d+$/.test(val)) return val;
  return '/dev/dri/renderD128';
}

function testEncoder(mode, driDevice = resolveDriDevice()) {
  const args = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.1'];
  if (mode === 'nvenc') {
    if (!fs.existsSync('/dev/nvidia0') && !fs.existsSync('/dev/nvidiactl')) return false;
    args.push('-c:v', 'h264_nvenc', '-f', 'null', '-');
  } else if (mode === 'qsv') {
    if (!fs.existsSync(driDevice)) return false;
    args.push('-init_hw_device', `qsv=hw:${driDevice}`, '-filter_hw_device', 'hw', '-vf', 'format=nv12,hwupload=extra_hw_frames=16', '-c:v', 'h264_qsv', '-f', 'null', '-');
  } else if (mode === 'vaapi') {
    if (!fs.existsSync(driDevice)) return false;
    args.push('-vaapi_device', driDevice, '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-f', 'null', '-');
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

function detectEncoderMode(requested = process.env.TRANSCODER_HWACCEL || 'auto', driDevice = resolveDriDevice()) {
  const mode = String(requested || 'auto').trim().toLowerCase();
  if (mode === 'none' || mode === 'cpu' || mode === 'libx264') {
    return 'libx264';
  }
  if (CANDIDATE_MODES.includes(mode)) {
    return testEncoder(mode, driDevice) ? mode : 'libx264';
  }
  for (const candidate of CANDIDATE_MODES) {
    if (testEncoder(candidate, driDevice)) return candidate;
  }
  return 'libx264';
}

module.exports = {
  CANDIDATE_MODES,
  detectEncoderMode,
  resolveDriDevice,
};
