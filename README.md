<div align="center">

# aio-transcoder

**A browser-playback helper built specifically for [AIOStreams](https://github.com/Viren070/AIOStreams) and [AIOStreams All-Local](https://github.com/oOflyeyesOo/AIOStreams-All-Local).**

Makes movies and shows from AIOStreams play smoothly with sound, subtitles, and accurate colors right in your web browser.

![Version](https://img.shields.io/badge/version-v1.2.0-10B981?style=flat-square)
![For AIOStreams](https://img.shields.io/badge/Built%20for-AIOStreams%20%26%20All--Local-6366F1?style=flat-square)
![Container](https://img.shields.io/badge/ghcr.io-aio--transcoder-2496ED?style=flat-square&logo=docker&logoColor=white)
![Hardware](https://img.shields.io/badge/HW%20Accel-NVENC%20%7C%20QSV%20%7C%20VAAPI%20%7C%20CPU-7C3AED?style=flat-square)

</div>

> **Note:** `aio-transcoder` is **not** a standalone media server like Plex or Jellyfin, and it does not find or host movies. It sits quietly in front of **AIOStreams** so your existing AIOStreams links and built-in Web Player work cleanly in web browsers too.

Ever opened an AIOStreams video in Chrome or Firefox and gotten **no audio**, a **black screen**, **washed-out colors**, or **missing subtitles** — even though the exact same video plays fine in the Stremio or Jellyfin desktop app?

Web browsers can't play every kind of audio and video file on their own. **`aio-transcoder` solves that automatically in the background:**

- **If you're using a desktop, TV, or phone app** (like Stremio Desktop, Jellyfin Media Player, Infuse, or Kodi), it steps out of the way and lets AIOStreams play the original file directly — no extra processing, no quality loss.
- **If you're watching in a web browser** (Chrome, Firefox, Edge, or Safari), it quietly converts only the parts your browser can't handle as you watch, so playback just works.

---

## Common use cases

- **Watching AIOStreams on a laptop or Chromebook:** Stream directly from AIOStreams' built-in Web Player (`/watch/`) in Chrome, Firefox, Edge, or Safari — even on devices where you can't install desktop apps.
- **Sharing your AIOStreams server with family & friends:** Give someone a browser link and they can just press play without troubleshooting silent audio tracks, black screens, or missing Blu-ray subtitles.
- **One server for both TVs and browsers:** Your Apple TV, Shield, Kodi, Infuse, and Stremio Desktop apps still get the untouched original quality from AIOStreams, while browser sessions get automatically converted on the fly.
- **Smoother playback on slower Wi-Fi or mobile data:** Offers a lighter 720p option alongside full quality so streams don't buffer endlessly when you're away from home.
- **Optional Stremio Web support:** Can generate signed playback links so browser-based Stremio Web streams benefit from the same audio and video fixes.
- **Using AIOStreams All-Local:** Already wired in and managed from the Setup Portal — set your graphics card option, preferred language, and bitrate/resolution limits right from **Catalog & playback → Playback & Jellyfin**.

---

## What it fixes for you

| Common problem | How `aio-transcoder` helps |
| :--- | :--- |
| **Video plays with no sound** | Converts surround-sound audio formats that browsers don't support into normal stereo audio — without touching the video quality. |
| **Black screen or won't start** | Converts unsupported video formats on the fly so they play smoothly in any modern browser. |
| **HDR looks dull or washed out** | Automatically adjusts bright HDR movies so colors look natural on standard screens. |
| **Buffering on slower connections** | Offers a lower-bandwidth 720p option alongside the original quality. |
| **Subtitles don't show up** | Displays both regular text subtitles (cached so toggling is instant) and image-based subtitles (like Blu-ray discs). |
| **Slow jumping/scrubbing** | Lets you jump straight to any point in a movie without waiting to convert everything before it. |
| **Heavy CPU usage** | Uses your graphics card (NVIDIA, Intel, or AMD) automatically when available, and safely falls back to the CPU if needed. |
| **Want to see what's happening?** | Open `/transcoder/ui` in your browser for a simple live view of active streams, speed, and cache space. |

---

## How it works (at a glance)

```text
  TV / Desktop / Phone Apps  ──▶  Plays the original file straight from AIOStreams
  Web Browsers (Chrome, etc.) ──▶  Automatically converts only what the browser needs
```

---

## Quick Start (Docker)

If you use **AIOStreams All-Local**, this is already wired in on port **`3001`**. To run it standalone with Docker Compose:

```yaml
services:
  transcoder:
    image: ghcr.io/ooflyeyesoo/aio-transcoder:latest
    ports:
      - "3001:3001"
    environment:
      - UPSTREAM_URL=http://aiostreams:3000
      - TRANSCODER_HWACCEL=auto
      - TRANSCODER_PREFERRED_LANG=eng,en
      - TRANSCODER_CACHE_MB=1536
```

---

<details>
<summary><strong>Technical details &amp; configuration (for power users)</strong></summary>

### Endpoints

| Endpoint | Purpose |
| :--- | :--- |
| `/health`, `/api/status` | JSON health status, version, detected GPU encoders, `probeCacheSize`, `vttCacheSize`, and `activeJobs` |
| `/transcoder/ui` | Auto-refreshing browser telemetry dashboard for active FFmpeg jobs and cache stats |

### Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3001` | Listening port |
| `UPSTREAM_URL` | `http://aiostreams:3000` | Internal AIOStreams server URL |
| `TRANSCODER_HWACCEL` | `auto` | `auto`, `nvenc`, `qsv`, `vaapi`, or `none` |
| `TRANSCODER_PREFERRED_LANG` | `eng,en` | Comma-separated preferred audio languages |
| `TRANSCODER_MAX_BITRATE` | *(unset)* | Optional video bitrate cap (e.g. `12M`, `8M`, `5M`, `3M`) |
| `TRANSCODER_MAX_HEIGHT` | `0` | Optional max video height (e.g. `1080`, `720`; `0` = uncapped) |
| `TRANSCODER_MAX_JOBS` | `2` | Maximum concurrent FFmpeg transcode jobs |
| `TRANSCODER_CACHE_MB` | `1536` | Sliding HLS segment cache ceiling in MiB |
| `TRANSCODER_CACHE_DIR` | *(system temp)* | Directory for cached HLS segments |
| `TRANSCODER_IDLE_SECONDS` | `60` | Idle timeout before stopping an FFmpeg job |
| `TRANSCODER_STREMIO_WEB` | *(auto)* | Optional Stremio Web integration toggle/URL |
| `TRANSCODER_SECRET` / `SECRET_KEY` | *(auto)* | Signing secret for HMAC-signed stream tokens |

### Under the hood
- Audio-only remux (`-c:v copy -c:a aac`) for AC3 / E-AC3 / DTS / TrueHD
- Multi-GPU probing (`h264_nvenc`, `h264_qsv`, `h264_vaapi`) with automatic `libx264` fallback
- `zscale`/`tonemap=hable` HDR → SDR tone-mapping applied before hardware upload
- 720p ABR HLS ladder, PGS/VOBSUB bitmap burn-in, cached WebVTT (`.vtt`) extraction with auth forwarding
- `15m` `ffprobe` cache, `350ms` seek coalescing, `2× maxrate` VBR buffer sizing, hashed session keys, startup orphan cache cleanup, and graceful `SIGTERM`/`SIGINT` shutdown

</details>
