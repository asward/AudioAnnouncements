"""Clips on disk and boards.json. No database."""

from __future__ import annotations

import json
import os
import re
import secrets
import tempfile
import time
import unicodedata
from pathlib import Path
from typing import Any

MAX_UPLOAD_BYTES = 20 * 1024 * 1024
TEMP_MAX_AGE = 3600  # one-off recordings are deleted after an hour

AUDIO_TYPES: dict[str, str] = {
    "mp3": "audio/mpeg",
    "wav": "audio/wav",
    "ogg": "audio/ogg",
    "oga": "audio/ogg",
    "opus": "audio/ogg",
    "m4a": "audio/mp4",
    "mp4": "audio/mp4",
    "aac": "audio/aac",
    "webm": "audio/webm",
    "flac": "audio/flac",
}
MIME_TO_EXT = {
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/wave": "wav",
    "audio/ogg": "ogg",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/aac": "aac",
    "audio/webm": "webm",
    "video/webm": "webm",
    "audio/flac": "flac",
}
RESERVED_CLIP_IDS = {"stop"}  # /t/{room}/stop is a trigger


class StorageError(ValueError):
    pass


class TooLarge(StorageError):
    pass


def slugify(text: str) -> str:
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    text = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return text[:60].strip("-")


def pick_extension(filename: str | None, content_type: str | None) -> str:
    if filename and "." in filename:
        ext = filename.rsplit(".", 1)[1].lower()
        if ext in AUDIO_TYPES:
            return ext
    mime = (content_type or "").split(";")[0].strip().lower()
    if mime in MIME_TO_EXT:
        return MIME_TO_EXT[mime]
    raise StorageError("unsupported audio type; use mp3, wav, ogg, opus, m4a, aac, webm or flac")


def _atomic_write_json(path: Path, data: Any) -> None:
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(data, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


class Storage:
    def __init__(self, data_dir: Path) -> None:
        self.clips_dir = data_dir / "clips"
        self.temp_dir = data_dir / "tmp"
        self.boards_path = data_dir / "boards.json"
        self.clips_dir.mkdir(parents=True, exist_ok=True)
        self.temp_dir.mkdir(parents=True, exist_ok=True)

    # --- clips -------------------------------------------------------------

    def list_clips(self) -> list[dict[str, Any]]:
        clips = []
        for path in sorted(self.clips_dir.iterdir()):
            if path.is_file() and not path.name.startswith("."):
                st = path.stat()
                clips.append({"id": path.stem, "file": path.name, "size": st.st_size, "mtime": int(st.st_mtime)})
        return clips

    def find_clip(self, clip: str) -> Path | None:
        """Find a clip by id ("doorbell") or file name ("doorbell.mp3")."""
        return self._find(self.clips_dir, clip)

    def find_temp(self, name: str) -> Path | None:
        return self._find(self.temp_dir, name)

    @staticmethod
    def _find(directory: Path, name: str) -> Path | None:
        stem, _, ext = name.partition(".")
        if slugify(stem) != stem or not stem:
            return None
        for path in directory.glob(f"{stem}.*"):
            if path.stem == stem and (not ext or path.suffix[1:] == ext):
                return path
        return None

    def _unique_id(self, wanted: str) -> str:
        base = slugify(wanted) or "clip"
        if base in RESERVED_CLIP_IDS:
            base = f"{base}-clip"
        candidate, n = base, 2
        while self.find_clip(candidate):
            candidate, n = f"{base}-{n}", n + 1
        return candidate

    def save_clip(self, name: str, ext: str, data: bytes) -> dict[str, Any]:
        self._check_size(data)
        clip_id = self._unique_id(name)
        path = self.clips_dir / f"{clip_id}.{ext}"
        self._write_file(path, data)
        return {"id": clip_id, "file": path.name, "size": len(data)}

    def save_temp(self, ext: str, data: bytes) -> str:
        """Store a one-off recording. Returns its file name."""
        self._check_size(data)
        self._prune_temp()
        name = f"rec-{secrets.token_hex(6)}.{ext}"
        self._write_file(self.temp_dir / name, data)
        return name

    def delete_clip(self, clip: str) -> bool:
        path = self.find_clip(clip)
        if not path:
            return False
        path.unlink()
        boards = self.get_boards()
        for board in boards["boards"]:
            board["clips"] = [b for b in board["clips"] if b["clip"] != path.stem]
        self.put_boards(boards)
        return True

    @staticmethod
    def _check_size(data: bytes) -> None:
        if len(data) > MAX_UPLOAD_BYTES:
            raise TooLarge("clip is larger than 20 MB")
        if not data:
            raise StorageError("empty upload")

    @staticmethod
    def _write_file(path: Path, data: bytes) -> None:
        tmp = path.with_name(f".{path.name}.tmp")
        tmp.write_bytes(data)
        os.replace(tmp, path)

    def _prune_temp(self) -> None:
        cutoff = time.time() - TEMP_MAX_AGE
        for path in self.temp_dir.iterdir():
            if path.stat().st_mtime < cutoff:
                path.unlink(missing_ok=True)

    # --- boards ------------------------------------------------------------

    def get_boards(self) -> dict[str, Any]:
        try:
            data = json.loads(self.boards_path.read_text())
        except FileNotFoundError:
            return {"boards": []}
        return validate_boards(data)

    def put_boards(self, data: Any) -> dict[str, Any]:
        boards = validate_boards(data)
        _atomic_write_json(self.boards_path, boards)
        return boards


def validate_boards(data: Any) -> dict[str, Any]:
    """Boards look like {"boards": [{"name": "Main", "clips": [{"clip": "doorbell", "label": "Door", "emoji": "🔔"}]}]}.

    label and emoji are optional. A bare clip id string is accepted for a button too.
    """
    if not isinstance(data, dict) or not isinstance(data.get("boards"), list):
        raise StorageError('boards must look like {"boards": [{"name": ..., "clips": [...]}]}')
    out = []
    for board in data["boards"]:
        if not isinstance(board, dict) or not isinstance(board.get("name"), str):
            raise StorageError("each board needs a name")
        clips = board.get("clips", [])
        if not isinstance(clips, list):
            raise StorageError("board clips must be a list of buttons")
        out.append({"name": board["name"].strip()[:60], "clips": [_button(b) for b in clips]})
    return {"boards": out}


def _button(item: Any) -> dict[str, str]:
    if isinstance(item, str):
        item = {"clip": item}
    if not isinstance(item, dict) or not isinstance(item.get("clip"), str) or not item["clip"]:
        raise StorageError('each board button needs a clip id: {"clip": ..., "label"?: ..., "emoji"?: ...}')
    button = {"clip": item["clip"]}
    for key, limit in (("label", 40), ("emoji", 16)):
        value = item.get(key)
        if value is not None and not isinstance(value, str):
            raise StorageError(f"button {key} must be text")
        if value and value.strip():
            button[key] = value.strip()[:limit]
    return button
