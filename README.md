<div align="center">

# aio-transcoder

**A browser-playback helper built specifically for [AIOStreams](https://github.com/Viren070/AIOStreams) and [AIOStreams All-Local](https://github.com/oOflyeyesOo/AIOStreams-All-Local).**

Makes movies and shows from AIOStreams play smoothly with sound, subtitles, and accurate colors right in your web browser.

![Version](https://img.shields.io/badge/version-v1.7.0-10B981?style=flat-square)
![For AIOStreams](https://img.shields.io/badge/Built%20for-AIOStreams%20%26%20All--Local-6366F1?style=flat-square)
![Container](https://img.shields.io/badge/ghcr.io-aio--transcoder-2496ED?style=flat-square&logo=docker&logoColor=white)
![Hardware](https://img.shields.io/badge/HW%20Accel-NVENC%20%7C%20QSV%20%7C%20VAAPI%20%7C%20CPU-7C3AED?style=flat-square)

</div>

> **Note:** `aio-transcoder` is **not** a standalone media server or content source. It sits on port **`:3001`** in front of `aiostreams:3000` so native apps keep untouched Direct Play while web browsers automatically receive compatible HLS streams.

```text
  TV / Desktop / Phone Apps  ──▶  :3001 aio-transcoder  ──▶  Original file (Direct Play)
  Web Browsers (Chrome, etc.) ──▶  :3001 aio-transcoder  ──▶  ffprobe + on-demand HLS
```

---

## Features & what they solve

| What you get | How it works under the hood |
| :--- | :--- |
| **Smart TV & player support** | Automatically negotiates codecs from any TV/client's `DeviceProfile` (`VideoCodec`, `AudioCodec`, `MaxStreamingBitrate`) — keeping 4K HEVC untouched on capable TVs and converting `DTS`/`TrueHD` → **`AC3 5.1`** when supported. |
| **Untouched local-decoder apps** | Players with their own built-in decoders (AIOStreams Desktop, Infuse, Kodi, mpv, VLC, Jellyfin Media Player, Swiftfin, Stremio Desktop, etc.) automatically pass straight through via `Client` header and `User-Agent` matching with zero re-encoding. |
| **Fixes silent browser audio** | Remuxes unsupported audio (**AC3, E-AC3 / DD+, DTS, TrueHD**) to stereo **AAC** (`-c:v copy -c:a aac`) without touching video quality, with preferred-language selection. |
| **Fixes black screens & playback failures** | Transcodes incompatible video (**HEVC / 10-bit**) on demand to H.264, supporting both `/jellyfin/Items/...` and profile-scoped `/jellyfin/<uuid>/<enc>/Items/...` URLs. |
| **Natural colors for HDR movies** | Detects **HDR10 / HLG / Dolby Vision** (`smpte2084`, `arib-std-b67`, `dovi`) and applies `zscale` + `hable` tone-mapping to SDR (`bt709`) before hardware upload. |
| **Lower CPU with GPU acceleration** | Auto-probes **NVIDIA NVENC**, **Intel QSV**, and **VAAPI** (`h264_nvenc`, `h264_qsv`, `h264_vaapi`), with automatic fallback to **`libx264`** if hardware encoding fails. |
| **Smoother streaming on slower connections** | Builds a multi-variant **HLS ABR ladder** (Original + **720p** rung only when source > 720p), adds **`-tag:v hvc1`** on copied HEVC for Safari/Apple TV, and uses `2× maxrate` VBR buffer sizing. |
| **Reliable text & Blu-ray subtitles** | Extracts text tracks to cached **WebVTT (`.vtt`)** (auth headers forwarded) and burns in **PGS / VOBSUB** bitmap subtitles on demand. |
| **Instant scrubbing & fast startup** | Keep-alive upstream pooling, in-flight `ffprobe`/`.vtt` deduplication, lazy FFmpeg spawn on first segment request for VOD playlists, atomic HLS segments (`temp_file`), `50ms` async polling, `15m` probe cache (`MediaStreams` fallback for slow Usenet/NZB), and `350ms` seek coalescing. |
| **Live status & built-in dashboard** | Real-time FFmpeg `-progress` speed, **why it transcoded** reason badges (e.g. `hevc hdr → h264 sdr · eac3 → aac`), active jobs, probe/VTT caches, CPU/RAM, and segment cache usage at **`/transcoder/ui`**, **`/api/status`**, and **`/health`**. |
| **Single-origin poster & image proxy** | Optional `AIOMETADATA_URL` proxies `/poster/*` and `/aiometa/*` on the same HTTPS hostname (and rewrites LAN `http://<ip>:<port>/poster/` URLs in `/jellyfin/` JSON) to eliminate Mixed Content errors. Also follows redirected `/jellyfin/Items/.../Images/...` thumbnails server-side (SSRF-guarded) with CORS headers. |
| **Safe by default** | HMAC-signed stream tokens for optional Stremio Web mode, hashed session keys, SSRF-guarded image proxying, automatic token/API-key redaction in logs, startup orphan cache cleanup, and graceful `SIGTERM`/`SIGINT` shutdown. |

---

## Common use cases

- **Watching AIOStreams in a browser:** Stream from `/watch/` or `/jellyfin/web/` on laptops, Chromebooks, or work PCs where you can't install desktop apps.
- **Sharing links with family & friends:** Everyone can hit play in Chrome, Firefox, Edge, or Safari without troubleshooting silent surround audio or missing subtitles.
- **One server for TVs and browsers:** Apple TV, Shield, Kodi, Infuse, and Stremio Desktop keep original Direct Play quality while browsers transcode only what they need.
- **Remote & mobile streaming:** Automatic 720p ABR rung plus optional `TRANSCODER_MAX_BITRATE` / `TRANSCODER_MAX_HEIGHT` caps keep buffering down on slower links.
- **Using AIOStreams All-Local:** Pre-wired on port `3001` and configurable directly from **Catalog & playback → Playback & Jellyfin** in the Setup Portal.

---

## Quick Start (Docker Compose)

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
      # Optional: uncomment if you run AIOMetadata and want /poster/ & /aiometa/
      # proxied over the same HTTPS hostname as AIOStreams (fixes Mixed Content).
      # - AIOMETADATA_URL=http://aiometadata:4005
```

> **Standalone reverse proxy / Cloudflare Tunnel tip:** Point your public hostname to **`http://transcoder:3001`** (not `http://aiostreams:3000`). Leave `AIOMETADATA_URL` unset if you don't use AIOMetadata—everything else works out of the box.

---

## Endpoints & Environment Variables

| Endpoint | Purpose |
| :--- | :--- |
| `/health`, `/api/status` | JSON health status, version, detected encoder, `probeCacheSize`, `vttCacheSize`, and `activeJobs` |
| `/transcoder/ui` | Auto-refreshing browser dashboard for active FFmpeg jobs and cache stats |
| `/poster/*`, `/aiometa/*` | Optional AIOMetadata proxy (active only when `AIOMETADATA_URL` is set) |

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3001` | Listening port |
| `UPSTREAM_URL` | `http://aiostreams:3000` | Internal AIOStreams server URL |
| `AIOMETADATA_URL` | *(unset)* | Optional internal AIOMetadata URL (e.g. `http://aiometadata:4005`) to proxy `/poster/*`, `/aiometa/*`, and rewrite LAN poster URLs |
| `TRANSCODER_PROXY_IMAGES` | `true` | Follow redirected `/jellyfin/Items/.../Images/...` thumbnails server-side with CORS headers (SSRF-guarded) |
| `TRANSCODER_HWACCEL` | `auto` | `auto`, `nvenc`, `qsv`, `vaapi`, or `none` |
| `TRANSCODER_PREFERRED_LANG` | `eng,en` | Comma-separated preferred audio languages |
| `TRANSCODER_MAX_BITRATE` | *(unset)* | Optional video bitrate cap (e.g. `12M`, `8M`, `5M`, `3M`) |
| `TRANSCODER_MAX_HEIGHT` | `0` | Optional max video height (e.g. `1080`, `720`; `0` = uncapped) |
| `TRANSCODER_MAX_JOBS` | `2` | Maximum concurrent FFmpeg transcode jobs |
| `TRANSCODER_SEG_TIMEOUT_MS` | `30000` | Max wait (ms) for segment generation (`5000`–`120000`) |
| `TRANSCODER_CACHE_MB` | `1536` | Sliding HLS segment cache ceiling in MiB |
| `TRANSCODER_CACHE_DIR` | *(system temp)* | Directory for cached HLS segments |
| `TRANSCODER_IDLE_SECONDS` | `60` | Idle timeout before stopping an FFmpeg job |
| `TRANSCODER_STREMIO_WEB` | *(auto)* | Optional Stremio Web signed-link mode |
| `TRANSCODER_SECRET` / `SECRET_KEY` | *(auto)* | Signing secret for HMAC-signed stream tokens |
