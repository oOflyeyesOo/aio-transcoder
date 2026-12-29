<div align="center">

# aio-transcoder

**A fast, automatic FFmpeg transcoding & poster-proxy sidecar built for [AIOStreams](https://github.com/Viren070/AIOStreams) and [AIOStreams All-Local](https://github.com/oOflyeyesOo/AIOStreams-All-Local).**

Makes movies and shows play smoothly with sound, accurate HDR colors, subtitles, and HTTPS-safe posters in any browser or Smart TV — while keeping native & desktop apps on untouched Direct Play.

![Version](https://img.shields.io/badge/version-v1.8.0-10B981?style=flat-square)
![For AIOStreams](https://img.shields.io/badge/Built%20for-AIOStreams%20%26%20All--Local-6366F1?style=flat-square)
![Container](https://img.shields.io/badge/ghcr.io-aio--transcoder-2496ED?style=flat-square&logo=docker&logoColor=white)
![Hardware](https://img.shields.io/badge/HW%20Accel-NVENC%20%7C%20QSV%20%7C%20VAAPI%20%7C%20CPU-7C3AED?style=flat-square)
![Tests](https://img.shields.io/badge/tests-16%20unit%20%2B%20Docker%20E2E-0EA5E9?style=flat-square)

</div>

> **Note:** `aio-transcoder` is **not** a standalone media server or content source. It sits on port **`:3001`** in front of `aiostreams:3000` so you never have to change your public domain, addons, or client logins.

```text
  TV / Desktop / Phone Apps  ──▶  :3001 aio-transcoder  ──▶  Original file (Direct Play)
  Smart TV (DeviceProfile)   ──▶  :3001 aio-transcoder  ──▶  Keep HEVC · DTS/TrueHD → AC3 5.1
  Web Browsers (Chrome, etc.)──▶  :3001 aio-transcoder  ──▶  On-demand HLS · HDR→SDR · VTT/PGS
  HTTPS Posters / Thumbnails ──▶  :3001 aio-transcoder  ──▶  /poster/ + /aiometa/ + CORS image proxy
```

---

## Highlights & what they solve

| What you get | How it works under the hood |
| :--- | :--- |
| **Smart TV & player support** | Automatically negotiates codecs from any client's `DeviceProfile` (`VideoCodec`, `AudioCodec`, `MaxStreamingBitrate`) — keeping 4K HEVC untouched on capable TVs and converting `DTS`/`TrueHD` → **`AC3 5.1`**. |
| **Untouched desktop & local-decoder apps** | Players with their own built-in decoders (`AIOStreams Desktop`, Infuse, Kodi, mpv, VLC, Jellyfin Media Player, Swiftfin, Stremio Desktop, etc.) pass straight through via `Client` header & `User-Agent` matching. |
| **Fixes silent browser audio** | Remuxes unsupported audio (**AC3, E-AC3 / DD+, DTS, TrueHD**) to stereo **AAC** (`-c:v copy -c:a aac`), with preferred-language selection and optional **`dynaudnorm`** dialogue boost (`TRANSCODER_AUDIO_NORMALIZE=true`). |
| **Fixes black screens & washed-out HDR** | Transcodes incompatible video (**HEVC / 10-bit**) to H.264, detects **HDR10 / HLG / Dolby Vision** (`smpte2084`, `arib-std-b67`, `dovi`), and applies `zscale` + `hable` tone-mapping to SDR (`bt709`). |
| **Real Intel, AMD & NVIDIA GPU support** | Ships **`intel-media-driver`**, **`libva-intel-driver`**, and **`mesa-va-gallium`**, supports custom **`TRANSCODER_DRI_DEVICE`**, adds GPU `-hwaccel` decoding on non-HDR/non-burn-in transcodes, and falls back to `libx264` automatically if hardware encoding fails. |
| **Instant stops & smarter ABR switching** | Handles `DELETE /jellyfin/Videos/ActiveEncodings` to kill stopped FFmpeg jobs immediately instead of waiting 60s, evicts exited/same-source ABR variants before touching other viewers, and aligns seeks with `-avoid_negative_ts make_zero`. |
| **Smooth scrubbing & fast startup** | `MediaStreams`-first `PlaybackInfo` fast path (skips `ffprobe` when metadata is complete), keep-alive pooling, lazy VOD FFmpeg spawn, `50ms` async polling, `temp_file` atomic HLS segments, height-aware 720p ABR rung, and `hvc1` tag on copied HEVC. |
| **Reliable text & Blu-ray subtitles** | Extracts text tracks to cached **WebVTT (`.vtt`)** (auth headers forwarded) and burns in **PGS / VOBSUB** bitmap subtitles on demand. |
| **Single-origin poster & image proxy** | Optional `AIOMETADATA_URL` proxies `/poster/*` and `/aiometa/*` on the same HTTPS hostname and rewrites LAN poster URLs (plain and JSON-escaped) in `/jellyfin/` and `/stremio/` responses. Follows redirected `/Images/` thumbnails server-side (SSRF-guarded) with CORS headers. |
| **Built-in admin dashboard** | Live auto-refreshing UI at **`/transcoder/ui`** with active jobs, transcode reasons, **Stop Job** & **Clear Cache** controls, fast-path hit rate, HW fallback counter, and the last 50 redacted `PlaybackInfo` decisions (no SSH needed!). |
| **Hardened by default** | Automatic token/`api_key` redaction in logs, SSRF-guarded image proxying, CSRF header guard on admin actions, HMAC-signed Stremio Web tokens, hashed session keys, orphan cache cleanup, and graceful `SIGTERM`/`SIGINT` shutdown. |

---

## Adding to an Existing AIOStreams Server (3 Steps)

If you already run AIOStreams in Docker, **you do not need to change your domain, Stremio addons, or client logins.** You just place `aio-transcoder` in front of `aiostreams` on the same Docker network.

### 1. Move `aiostreams` off the public host port
In your existing `docker-compose.yml`, remove (or comment out) the `ports:` mapping on `aiostreams` — it keeps listening on **`3000`** inside Docker:

```yaml
services:
  aiostreams:
    image: ghcr.io/viren070/aiostreams:latest
    container_name: aiostreams
    # Remove the old host port mapping so transcoder takes it over:
    # ports:
    #   - "3000:3000"
    networks:
      - aio-net

  transcoder:
    image: ghcr.io/ooflyeyesoo/aio-transcoder:latest
    container_name: aio-transcoder
    restart: unless-stopped
    ports:
      - "3001:3001"   # Use "3000:3001" if clients previously used port 3000
    environment:
      - PORT=3001
      - UPSTREAM_URL=http://aiostreams:3000
      - TRANSCODER_HWACCEL=auto
      - TRANSCODER_PREFERRED_LANG=eng,en
      - TRANSCODER_CACHE_MB=1536
      # Optional: smooth 5.1 -> stereo dialogue volume boost
      # - TRANSCODER_AUDIO_NORMALIZE=true
      # Optional: if you also run AIOMetadata, uncomment to proxy /poster/ and
      # /aiometa/ over the same HTTPS hostname (fixes Mixed Content errors).
      # - AIOMETADATA_URL=http://aiometadata:4005
    tmpfs:
      - /tmp/transcode-cache:size=2G,uid=1000,gid=1000
    # Optional Intel/AMD GPU acceleration (VAAPI / QSV):
    # devices:
    #   - /dev/dri:/dev/dri
    networks:
      - aio-net
    depends_on:
      - aiostreams

networks:
  aio-net:
```

> **Using an NVIDIA GPU?** Skip `devices: /dev/dri` and pass `gpus: all` (or `deploy.resources.reservations.devices`) with the NVIDIA Container Toolkit. With neither, `aio-transcoder` automatically uses CPU (`libx264`).
>
> **Multi-GPU Intel/AMD host?** Set `TRANSCODER_DRI_DEVICE=/dev/dri/renderD129` (defaults to `/dev/dri/renderD128`).

### 2. Update your reverse proxy or Cloudflare Tunnel target *(same domain!)*
- **Using LAN IP / Nginx / Caddy / Traefik / Tailscale on the old host port:** you're already done — `transcoder` now owns that port and forwards everything transparently.
- **Using a Cloudflare Tunnel (or proxy using the Docker service name):** keep your **exact same public domain** (e.g. `https://stream.example.com`) and switch only the internal service target from `http://aiostreams:3000` to **`http://transcoder:3001`**.
- **Using AIOMetadata privately over HTTPS:** set `AIOMETADATA_URL=http://aiometadata:4005` on `transcoder`. Leave it unset if you don't use AIOMetadata or already expose it over HTTPS.

### 3. Recreate and verify
```bash
docker compose up -d
curl -s http://127.0.0.1:3001/health
```
- Confirm `"status":"ok"` and your detected `encoderMode` (`nvenc`, `qsv`, `vaapi`, or `libx264`).
- Open **`/transcoder/ui`** to view live jobs, hit rates, recent `PlaybackInfo` decisions, and **Stop / Clear Cache** controls.

---

### Using AIOStreams All-Local?
Nothing extra to wire — `aio-transcoder` is pre-configured on port `3001` (with `AIOMETADATA_URL` connected) and configurable from **Catalog & playback → Playback & Jellyfin** in the Setup Portal.

---

## Endpoints & Environment Variables

| Endpoint | Purpose |
| :--- | :--- |
| `/health`, `/api/status` | JSON health, version, encoder/DRI info, uptime, counters, `activeJobs`, and `recentDecisions` |
| `/transcoder/ui` | Auto-refreshing browser dashboard with decision log and **Stop / Clear Cache** controls |
| `/poster/*`, `/aiometa/*` | Optional AIOMetadata proxy (active only when `AIOMETADATA_URL` is set) |
| `DELETE /jellyfin/Videos/ActiveEncodings` | Immediately terminates matching active FFmpeg session(s) on Stop |
| `POST /api/jobs/:key/kill`, `POST /api/cache/clear` | Dashboard admin actions (require `X-Transcoder-Action: 1` header) |

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3001` | Listening port |
| `UPSTREAM_URL` | `http://aiostreams:3000` | Internal AIOStreams server URL |
| `AIOMETADATA_URL` | *(unset)* | Optional internal AIOMetadata URL (e.g. `http://aiometadata:4005`) for `/poster/*`, `/aiometa/*`, and LAN poster URL rewriting |
| `TRANSCODER_PROXY_IMAGES` | `true` | Follow redirected `/jellyfin/Items/.../Images/...` thumbnails server-side with CORS headers (SSRF-guarded) |
| `TRANSCODER_HWACCEL` | `auto` | `auto`, `nvenc`, `qsv`, `vaapi`, or `none` |
| `TRANSCODER_DRI_DEVICE` | `/dev/dri/renderD128` | Render node used for VAAPI/QSV hardware transcoding |
| `TRANSCODER_PREFERRED_LANG` | `eng,en` | Comma-separated preferred audio languages |
| `TRANSCODER_AUDIO_NORMALIZE` | `false` | Apply `dynaudnorm` when downmixing/transcoding to stereo AAC for clearer dialogue |
| `TRANSCODER_MAX_BITRATE` | *(unset)* | Optional video bitrate cap (e.g. `12M`, `8M`, `5M`, `3M`) |
| `TRANSCODER_MAX_HEIGHT` | `0` | Optional max video height (e.g. `1080`, `720`; `0` = uncapped) |
| `TRANSCODER_MAX_JOBS` | `2` | Maximum concurrent FFmpeg transcode jobs |
| `TRANSCODER_SEG_TIMEOUT_MS` | `30000` | Max wait (ms) for segment generation (`5000`–`120000`) |
| `TRANSCODER_CACHE_MB` | `1536` | Sliding HLS segment cache ceiling in MiB |
| `TRANSCODER_CACHE_DIR` | *(system temp)* | Directory for cached HLS segments |
| `TRANSCODER_IDLE_SECONDS` | `60` | Idle timeout before stopping an FFmpeg job |
| `TRANSCODER_STREMIO_WEB` | `false` | Optional Stremio Web signed-link mode |
| `TRANSCODER_SECRET` / `SECRET_KEY` | *(auto)* | Signing secret for HMAC-signed stream tokens |

---

## Architecture & Development

```text
src/
├── server.js        # HTTP router, FFmpeg session manager, ActiveEncodings & admin endpoints
├── codec_policy.js  # DeviceProfile negotiation, HDR/subtitles, FFmpeg args & smart eviction
├── gpu_probe.js     # NVENC / QSV / VAAPI probing with configurable render device
├── proxy.js         # AIOMetadata proxy, JSON URL rewriter, SSRF-safe image proxy & redaction
└── dashboard.js     # Ring-buffer decision log & /transcoder/ui HTML dashboard
```

```bash
npm test
```

<div align="center">

<sub>MIT License · Built for <a href="https://github.com/Viren070/AIOStreams">AIOStreams</a> &amp; <a href="https://github.com/oOflyeyesOo/AIOStreams-All-Local">AIOStreams All-Local</a></sub>

</div>
