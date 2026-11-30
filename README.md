# Announcer

One-way home announcements: soundboard clips, phone recordings and live push-to-talk, played through a headless VLC in each room. Home Assistant can drive the same players over VLC's telnet interface. See [CLAUDE.md](CLAUDE.md) for the design.

## Setup

1. On every Pi: clone the repo, `cp .env.example .env`, and fill it in (same `VLC_PASSWORD` everywhere). Set `ALSA_DEVICE` from `aplay -L`.
2. On the main Pi: edit `config/rooms.toml`, `mkdir -p data`, then `docker compose up -d --build`.
3. On each extra room Pi: `docker compose -f compose.room.yaml up -d --build`.
4. Point your HTTPS reverse proxy at `<main-pi>:8080`, open it on your phone, and enter `APP_TOKEN` under ⚙️.
5. Home Assistant: add a "VLC media player via Telnet" entry per room at `<room-ip>:4212` with `VLC_PASSWORD`.

## URLs

- `/` full app, `/r/{room}` locked to one room, `/r/all` all rooms. Each can be installed as its own home-screen app.
- `GET /t/{room}/{clip}?token=…&mode=now|queue` and `GET /t/{room}/stop?token=…` for NFC tags, Shortcuts and HA `rest_command`. `{room}` can be `all` or `kitchen,office`.

## Development

```bash
cd app
python -m venv .venv && .venv/bin/pip install -e '.[dev]'
.venv/bin/ruff check . && .venv/bin/ruff format --check . && .venv/bin/pytest
ROOMS_CONFIG=../config/rooms.toml DATA_DIR=../data MEDIA_BASE_URL=http://127.0.0.1:8080 \
  .venv/bin/uvicorn announcer.main:create_app --factory --port 8080
```
