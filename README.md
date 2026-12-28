<div align="center">

# aio-transcoder

**Lightweight FFmpeg HLS transcoding & muxing proxy sidecar for AIOStreams.**

![Version](https://img.shields.io/badge/version-v1.2.0-10B981?style=flat-square)
![Container](https://img.shields.io/badge/ghcr.io-aio--transcoder-2496ED?style=flat-square&logo=docker&logoColor=white)
![Hardware](https://img.shields.io/badge/HW%20Accel-NVENC%20%7C%20QSV%20%7C%20VAAPI%20%7C%20CPU-7C3AED?style=flat-square)

</div>

`aio-transcoder` sits transparently on **`:3001`** in front of `aiostreams:3000` so native clients keep untouched **Direct Play** while web browsers automatically receive compatible HLS streams.

```text
  Native Apps (Jellyfin Media Player, Stremio Desktop, Infuse, Kodi)
        └──▶ :3001 aio-transcoder ──▶ Direct Play passthrough ──▶ :3000 AIOStreams

  Web Browsers (Chrome, Firefox, Edge, Safari)
        └──▶ :3001 aio-transcoder ──▶ ffprobe + on-demand HLS ──▶ :3000 AIOStreams
```

---

## Features

| Capability | What it does |
| :--- | :--- |
| **Zero-touch Direct Play** | Native apps bypass transcoding completely and stream original files untouched. |
| **Audio-only remux** | Remuxes incompatible browser audio (**AC3, E-AC3, DTS, TrueHD**) to AAC (`-c:v copy -c:a aac`) without re-encoding video. |
| **GPU + CPU fallback** | Auto-probes **NVIDIA NVENC**, **Intel QSV**, and **VAAPI**, with automatic fallback to **`libx264`** if hardware encode fails. |
| **HDR → SDR tone-mapping** | Detects `smpte2084` / `arib-std-b67` / Dolby Vision streams and applies `hable` tone-mapping for accurate browser colors. |
| **ABR 720p ladder** | Generates a multi-variant HLS master playlist (Original + 720p rung) for adaptive playback. |
| **Subtitles (Text & Bitmap)** | Extracts text subtitles to **WebVTT (`.vtt`)** (cached, auth-forwarded) and burns in **PGS / VOBSUB** bitmap subtitles on demand. |
| **Fast seek & `ffprobe` cache** | Caches `ffprobe` metadata for **15 minutes** and coalesces timeline scrubs (`350ms`) for responsive follow-seek VOD HLS. |
| **Live telemetry UI** | Auto-refreshing dashboard showing FFmpeg `-progress` speed, active jobs, GPU status, probe/VTT caches, and cache meter at `/transcoder/ui`, `/api/status`, and `/health`. |
| **Signed stream tokens** | HMAC-signed stream URLs (`TRANSCODER_SECRET` / `SECRET_KEY`) prevent unauthorized transcode triggers. |

---

## Quick Start (Docker)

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

## Endpoints

| Endpoint | Purpose |
| :--- | :--- |
| `/health`, `/api/status` | JSON health status, version, detected GPU encoders, `probeCacheSize`, `vttCacheSize`, and `activeJobs` |
| `/transcoder/ui` | Auto-refreshing browser telemetry dashboard for active FFmpeg jobs and cache stats |

---

## Environment Variables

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
| `TRANSCODER_SECRET` / `SECRET_KEY` | *(auto)* | Signing secret for stream tokens |
