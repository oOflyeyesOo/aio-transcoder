# aio-transcoder

Lightweight FFmpeg HLS transcoding & muxing proxy sidecar for **AIOStreams**.

Sits transparently on `:3001` in front of `aiostreams:3000`:
- **Native apps** (Jellyfin Media Player, Stremio Desktop, Infuse, Kodi) keep untouched **Direct Play**.
- **Browsers (Chrome, Firefox, etc.)** get automatic `ffprobe` inspection and on-demand HLS transcoding:
  - **Audio-only remux** (`-c:v copy -c:a aac`) for AC3 / E-AC3 / DTS / TrueHD.
  - **Video + Audio transcode** (`h264_nvenc` / `h264_qsv` / `h264_vaapi` / `libx264` with automatic CPU fallback) for HEVC / 10-bit streams, with HDR-to-SDR tone-mapping.
  - **Follow-seek VOD HLS** for instant scrubbing anywhere in the timeline.
  - **Preferred-language audio track selection** and **WebVTT (`.vtt`) subtitle extraction**.

## Environment Variables

| Variable | Default | Description |
|---|---:|---|
| `PORT` | `3001` | Listening port |
| `UPSTREAM_URL` | `http://aiostreams:3000` | Internal AIOStreams server URL |
| `TRANSCODER_HWACCEL` | `auto` | `auto`, `vaapi`, `qsv`, `nvenc`, or `none` |
| `TRANSCODER_PREFERRED_LANG` | `eng,en` | Comma-separated preferred audio languages |
| `TRANSCODER_MAX_JOBS` | `2` | Maximum concurrent FFmpeg transcode jobs |
| `TRANSCODER_CACHE_MB` | `1536` | Sliding HLS segment cache ceiling in MiB |
| `TRANSCODER_IDLE_SECONDS` | `60` | Idle timeout before stopping an FFmpeg job |
| `TRANSCODER_MAX_BITRATE` | *(unset)* | Optional video bitrate cap (e.g. `10M`, `6M`) |
| `TRANSCODER_MAX_HEIGHT` | `0` | Optional max video height (e.g. `1080`, `720`) |
