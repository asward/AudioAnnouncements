"""Load room definitions from rooms.toml and settings from the environment."""

from __future__ import annotations

import os
import re
import tomllib
from dataclasses import dataclass
from pathlib import Path

ROOM_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
RESERVED_ROOM_IDS = {"all"}


@dataclass(frozen=True)
class Room:
    id: str
    name: str
    vlc_url: str
    password: str
    default_volume: int | None = None


@dataclass(frozen=True)
class Settings:
    rooms: dict[str, Room]
    data_dir: Path
    web_dir: Path
    media_base_url: str
    app_token: str | None
    media_token: str | None
    live_chime: str | None
    live_max_seconds: float


def _env(name: str, default: str | None = None) -> str | None:
    value = os.environ.get(name, "").strip()
    return value or default


def load_rooms(path: Path, default_password: str) -> dict[str, Room]:
    with path.open("rb") as f:
        data = tomllib.load(f)
    rooms: dict[str, Room] = {}
    for room_id, spec in (data.get("rooms") or {}).items():
        if not ROOM_ID_RE.match(room_id) or room_id in RESERVED_ROOM_IDS:
            raise ValueError(f"invalid room id {room_id!r}: use a lowercase slug, not 'all'")
        if "vlc_url" not in spec:
            raise ValueError(f"room {room_id!r} is missing vlc_url")
        volume = spec.get("default_volume")
        if volume is not None and not 0 <= int(volume) <= 100:
            raise ValueError(f"room {room_id!r}: default_volume must be 0-100")
        rooms[room_id] = Room(
            id=room_id,
            name=str(spec.get("name", room_id)),
            vlc_url=str(spec["vlc_url"]).rstrip("/"),
            password=str(spec.get("vlc_password", default_password)),
            default_volume=int(volume) if volume is not None else None,
        )
    if not rooms:
        raise ValueError(f"no rooms defined in {path}")
    return rooms


def load_settings() -> Settings:
    rooms_path = Path(_env("ROOMS_CONFIG", "/config/rooms.toml"))
    default_web = Path(__file__).resolve().parent.parent / "web"
    media_base_url = _env("MEDIA_BASE_URL")
    if not media_base_url:
        raise ValueError("MEDIA_BASE_URL must be set to the app's LAN URL, e.g. http://192.168.1.20:8080")
    return Settings(
        rooms=load_rooms(rooms_path, _env("VLC_PASSWORD", "")),
        data_dir=Path(_env("DATA_DIR", "/data")),
        web_dir=Path(_env("WEB_DIR", str(default_web))),
        media_base_url=media_base_url.rstrip("/"),
        app_token=_env("APP_TOKEN"),
        media_token=_env("MEDIA_TOKEN"),
        live_chime=_env("LIVE_CHIME"),
        live_max_seconds=float(_env("LIVE_MAX_SECONDS", "60")),
    )
