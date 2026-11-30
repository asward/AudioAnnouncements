# CLAUDE.md — Announcer

A self-hosted, one-way announcement system for the home. A small web app (installable as a PWA) plays stored clips, phone recordings and live push-to-talk audio to one room, several rooms or every room. Each room is a VLC instance in a container. The VLC telnet interfaces stay open so Home Assistant can use the same players through its `vlc_telnet` integration.

**All audio goes through VLC**, including live talk. A delay of 1–2 s is acceptable: these are announcements, not conversations.

## Goals

1. **Soundboards:** stored clips, grouped into boards, triggered by tapping buttons in the PWA.
2. **Record and send:** hold to record on the phone, release to play now and/or save it to a board.
3. **Live announce:** push-to-talk from the phone mic to the selected rooms, through VLC.
4. **Rooms:** every action targets one room, several rooms or all rooms. Rooms don't need to stay in sync.
5. **URLs per room:**
   - a PWA view per room (`/r/{room}`) you can bookmark or install
   - simple trigger URLs for NFC tags, phone shortcuts or HA `rest_command`
6. **HA coexistence:** HA plays clips and TTS on any room's VLC over telnet. The app never needs HA to work.

## Non-goals

- Synced multi-room playback (no Snapcast).
- Two-way audio, low-latency intercom, or ducking and resuming music.
- User accounts. The app runs on a trusted LAN. The user's existing reverse proxy terminates HTTPS. A shared token is the only auth.

## Environment and constraints

- **Hosts:** Raspberry Pi 4 (one per room, or any Linux box with a speaker). Images must build for **linux/arm64** and stay light: no runtime build toolchains, and no transcoding.
- **HTTPS:** provided outside this stack by the user's reverse proxy, which forwards to `app:8080`. The PWA needs a secure context for `getUserMedia`, so always test the mic through the HTTPS URL.
- **Audio output:** VLC is the only process that touches the sound card on each Pi, so **no sound server is needed**. Pass `/dev/snd` to the VLC container and use VLC's ALSA output (`--aout=alsa`, with the device set in config). If the host already runs PipeWire or PulseAudio, mounting its socket is a supported alternative, but not the default.

## Architecture

```
Phone PWA ──HTTPS (external proxy)──► app:8080  (main Pi)
   │  REST: rooms, boards, clips, play/queue/stop
   │  WS /ws/live?rooms=…: raw PCM while push-to-talk is held
   ▼
app (FastAPI)
   ├─ /media/clips/{name}      → clip files over HTTP (VLC fetches these)
   ├─ /media/live/{session}.wav → live stream: endless WAV, fanned out to every subscriber
   └─ controls each room's VLC over its HTTP interface (vlc:8081, LAN, password)

room Pi (×N)                        main Pi also runs a room
  vlc (cvlc, headless, ALSA → speaker)
   ├─ HTTP interface :8081 → controlled by app
   └─ telnet :4212        → controlled by HA (vlc_telnet)
```

### How playback works

- **Clips:** the app tells each target VLC to play `{MEDIA_BASE_URL}/media/clips/{name}`. VLC fetches the file over HTTP from the app, so clips never need copying to the room Pis.
- **Live talk:**
  1. The PWA streams PCM over a WebSocket.
  2. The app wraps it in a streaming WAV container (a 44-byte header with the size fields set to `0xFFFFFFFF`) and sends it to every VLC that requests the session URL.
  3. The app tells each target VLC to play `{MEDIA_BASE_URL}/media/live/{session}.wav`.
  4. When talk stops, the app ends the HTTP responses and VLC finishes on its own.
- **Live interrupts:** starting a live session works like "play now". It clears and replaces whatever the target rooms are playing. Nothing resumes afterwards.
- **Control channels:** the app uses each VLC's HTTP interface and HA uses telnet. They share each room's playlist but never one control connection.

## Stack

- **Backend:** Python 3.12, FastAPI, uvicorn, httpx. Use `tomllib` from the standard library for the rooms config. Keep dependencies few. Use no ORM and no database: state lives in JSON and files on disk.
- **Frontend:** vanilla JS, HTML and CSS with **no build step**, served by FastAPI. It needs a manifest and a service worker that caches the app shell only, never audio or API responses.
- **VLC image:** `debian:bookworm-slim` with `vlc-bin`, `vlc-plugin-base` and the ALSA output, and no GUI packages. **VLC refuses to run as root**: create a user in the `audio` group and run `cvlc` as that user.
- **No ffmpeg or pacat needed.** The live path is PCM wrapped in WAV, and VLC does the decoding.

## Repository layout

```
compose.yaml            # main Pi: app + vlc
compose.room.yaml       # extra room Pis: vlc only
.env.example            # APP_TOKEN, VLC_PASSWORD, MEDIA_BASE_URL, ALSA_DEVICE
config/rooms.toml       # room definitions (read-only at runtime)
vlc/Dockerfile
vlc/entrypoint.sh       # builds cvlc args from env
app/Dockerfile
app/pyproject.toml
app/announcer/
  main.py               # FastAPI app, routes, static mount
  config.py             # load rooms.toml + env
  vlc.py                # VLC HTTP client: play, enqueue, stop, status, volume
  rooms.py              # resolve targets ("all", list, single); fan-out with per-room error collection
  live.py               # WS ingest → WAV stream fan-out to subscribers
  storage.py            # clips dir + boards.json (atomic writes)
app/web/
  index.html
  app.js
  live-worklet.js       # AudioWorklet: mic → 16-bit PCM frames
  sw.js
  manifest.webmanifest
  icons/
```

## Rooms config

`config/rooms.toml`:

```toml
[rooms.kitchen]
name = "Kitchen"
vlc_url = "http://192.168.1.21:8081"
default_volume = 80        # optional, 0–100

[rooms.office]
name = "Office"
vlc_url = "http://192.168.1.22:8081"
```

- The room id (the table key) is a URL-safe slug and is used in all URLs. `all` is reserved.
- The VLC password comes from `VLC_PASSWORD` (the same on every room) unless a room sets `vlc_password`.
- `MEDIA_BASE_URL` is the address the **room Pis** use to reach the app over plain HTTP on the LAN (for example `http://192.168.1.20:8080`). It's not the external HTTPS URL.

## API

Target rooms go in the request as `rooms`: either `"all"`, a single id, or a list of ids. Fan-out runs concurrently. The response reports success or error **per room**, so one offline room never fails the whole request.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/rooms` | List rooms with their reachability and VLC state |
| GET | `/api/clips` | List clips |
| POST | `/api/clips` | Upload a clip (multipart). PWA recordings come in here too |
| DELETE | `/api/clips/{name}` | Delete a clip |
| GET/PUT | `/api/boards` | Read or replace the board definition |
| POST | `/api/play` | `{clip, rooms, mode: "now" \| "queue"}` |
| POST | `/api/stop` | `{rooms}` stops playback and clears the playlist |
| POST | `/api/volume` | `{rooms, level}` |
| WS | `/ws/live?rooms=…` | Push-to-talk session |
| GET | `/media/clips/{name}` | Clip file (VLC fetches this) |
| GET | `/media/live/{session}.wav` | Live stream (VLC fetches this) |

### URLs per room

- **Room UI:** `/r/{room}` opens the PWA locked to that room, and `/r/all` opens it targeting all rooms. You can add a separate home-screen icon for each room. The manifest `start_url` follows whichever room URL you installed from.
- **Trigger URLs** (for NFC tags, phone shortcuts or HA `rest_command`):
  - `GET /t/{room}/{clip}?token=…&mode=now|queue` plays a clip.
  - `GET /t/{room}/stop?token=…` stops playback.
  - `{room}` can be `all` or a comma-separated list (`kitchen,office`).
  - Respond with tiny JSON, or with plain text if `Accept` asks for it.
  - These are deliberately GET with side effects, so they only work with a valid token.

### Auth

- `/api/*`, `/ws/*` and `/t/*` require `APP_TOKEN` when it's set. REST calls send it as a bearer header, and WebSocket and trigger URLs send it as `?token=`. The PWA stores the token in localStorage (wrapped in try/catch).
- `/media/*` is open on the LAN by default, because VLC can't easily send headers. If `MEDIA_TOKEN` is set, require `?token=` on media URLs and add it automatically to every URL the app sends to VLC.
- Never log tokens or passwords.

## Clip handling

- Store clips as uploaded, with no conversion. VLC plays m4a/aac (iOS), webm/opus (Chrome), mp3, wav and ogg.
- Sanitize names (slugify, prevent path traversal) and limit uploads to 20 MB.
- **Play now:** VLC `pl_empty`, then `in_play`. **Queue:** `in_enqueue`, then start playback if the room is idle.
- **VLC quirk:** finished items stay in the playlist and can replay. Run with `--no-loop --no-repeat --play-and-stop`, and "play now" always clears first.

## Live talk

- **Capture:** `getUserMedia({audio: {echoCancellation: true, noiseSuppression: true}})` feeds an AudioWorklet that downsamples to **16 kHz mono s16le** and sends a binary WebSocket frame about every 40 ms. Don't use MediaRecorder for live audio: iOS output (fragmented mp4) doesn't stream well.
- **Protocol:** JSON `{type:"start", sampleRate:16000, channels:1}`, then binary frames, then `{type:"stop"}` or a socket close.
- **Server:**
  1. Create a session id. Then, *before* telling VLC to play, buffer about 300 ms of audio so VLC doesn't hit an empty stream and give up.
  2. Tell each target room to play `/media/live/{session}.wav`.
  3. Each HTTP subscriber gets the WAV header, then the buffered audio, then live frames from its own bounded queue. If a slow subscriber's queue overflows, drop its oldest frames.
  4. On stop, flush, end every response and delete the session after a short grace period.
- **VLC options for live:** `--network-caching=500` is the starting point. Tune it on real hardware.
- **Limits:** one live session at a time (reject a second one clearly), auto-stop after 60 s, and an optional pre-announce chime clip played first in queue mode.
- **PWA:** hold-to-talk button (pointer events, works with touch), a "LIVE → Kitchen, Office" indicator, and the room selector locked during a session.

## Compose

- **`compose.yaml` (main Pi):**
  - `app`: publishes `8080`, with `./data` and `./config` mounted.
  - `vlc`: publishes `8081` (HTTP interface, password protected) and `4212` (telnet for HA), with `/dev/snd` passed in and `group_add: audio`.
  - Both services use `restart: unless-stopped`.
- **`compose.room.yaml` (other Pis):** the `vlc` service only, with the same image and env.
- **HA:** add one VLC media player via Telnet entry per room, at `<room-ip>:4212` with `VLC_PASSWORD`.
- **Secrets:** they live in `.env`. Never commit `.env`.

## Conventions

- Keep it small and readable, and prefer the standard library. Every dependency must be justified on a Pi.
- Use type hints throughout. Use `ruff` for lint and format.
- Write JSON atomically (write to a temp file, then `os.replace`).
- Log in plain text to stdout.
- Room fan-out uses `asyncio.gather` with per-call timeouts (about 2 s), so an offline Pi never blocks other rooms.
- The frontend must work in iOS Safari and Android Chrome.

## Commands

```bash
docker compose build                         # on the Pi; elsewhere: docker buildx build --platform linux/arm64
docker compose up -d                         # main Pi
docker compose -f compose.room.yaml up -d    # each extra room
docker compose logs -f app
curl -u :$VLC_PASSWORD http://<room-ip>:8081/requests/status.json
aplay -l                                     # find the ALSA device for ALSA_DEVICE
```

## Testing checklist

- A clip plays in one room, in a list of rooms and in all rooms. Queue mode plays clips back to back. "Play now" interrupts.
- With one room Pi powered off, the others still play and the response marks that room as failed.
- HA `media_player.play_media` on a room's VLC works while the app is running.
- iOS (m4a) and Android (webm) recordings upload and play.
- Live talk reaches every selected room within about 2 s, ends cleanly, and rejects a second talker.
- `/r/{room}` installs as a separate PWA and opens locked to that room.
- `/t/{room}/{clip}` works from an iOS Shortcut and an NFC tag, and fails without a token.
- After a reboot, all containers come back and audio still works.

## Open decisions

- Whether HA should also call `/t/...` or `/api/play` so everything shares one clip library. The endpoints already support it.
- The final `--network-caching` value for live, tuned on real hardware.
