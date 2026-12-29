# Proposal: Customizable Per-Device Transcode Rules

**Status:** Draft / Future enhancement  
**Context:** Rigid preset names (`TRANSCODER_DEVICE_PROFILES=tizen:tv-safe`) were removed in `v1.3.2` so `aio-transcoder` stays 100% automatic by default (local-decoder passthrough + browser auto-HLS + Smart TV `DeviceProfile` negotiation with `AC3 5.1`).

If per-device overrides are added later, they should allow overriding individual knobs rather than forcing rigid device-brand presets:

## Proposed Rule Knobs

| Knob | Values | Purpose |
| :--- | :--- | :--- |
| `match` | substring/regex on `DeviceId`, `X-Device-Name`, AIOStreams profile path, or `User-Agent` | Scope a rule to one specific room, TV, or user profile |
| `mode` | `auto` \| `direct` \| `force` | Override automatic detection |
| `maxh` | `0`, `1080`, `720`, `480` | Resolution cap for older hardware or slower links |
| `maxbr` | e.g. `20M`, `8M`, `5M`, `3M` | Video bitrate cap |
| `acodec` | `copy` \| `aac:2` \| `ac3:6` \| `eac3:6` | Target audio codec and channel count |
| `hevc` | `auto` \| `allow` \| `deny` | Override HEVC/10-bit handling |
| `hdr` | `auto` \| `tonemap` \| `copy` | Force HDR → SDR tone-mapping or keep HDR |
| `subs` | `auto` \| `vtt` \| `burn` | Subtitle delivery preference |
| `lang` | e.g. `jpn,eng` | Per-room/user preferred audio language |

## Design Principles
- **Zero config by default:** Automatic behavior (`local-decoder` passthrough, browser auto-HLS, Smart TV `DeviceProfile` negotiation) remains unchanged when no rules are defined.
- **No brand assumptions:** Never ship default rules that assume a TV brand (e.g., Tizen/webOS) is slow or 1080p-only.
- **Optional UI:** Expose rules in the AIOStreams All-Local Setup Portal only as a collapsible advanced editor with live matching preview (e.g., *"Which rule matched the last request?"*).
