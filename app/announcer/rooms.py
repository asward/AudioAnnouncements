"""Resolve room targets and fan out calls with per-room error collection."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import Any

from .config import Room
from .vlc import VLCError

log = logging.getLogger("announcer.rooms")

# Each VLC call has its own ~2 s timeout; this caps a whole multi-call operation.
ROOM_TIMEOUT = 5.0


class UnknownRoom(ValueError):
    pass


def parse_spec(spec: str | list[str]) -> list[str]:
    if isinstance(spec, str):
        return [part.strip() for part in spec.split(",") if part.strip()]
    return [str(part).strip() for part in spec if str(part).strip()]


def resolve(spec: str | list[str], rooms: dict[str, Room]) -> list[Room]:
    """Turn "all", "kitchen", "kitchen,office" or ["kitchen", "office"] into rooms."""
    ids = parse_spec(spec)
    if not ids:
        raise UnknownRoom("no rooms given")
    if "all" in ids:
        return list(rooms.values())
    unknown = [i for i in ids if i not in rooms]
    if unknown:
        raise UnknownRoom(f"unknown room(s): {', '.join(unknown)}")
    return [rooms[i] for i in dict.fromkeys(ids)]


async def fan_out(targets: list[Room], fn: Callable[[Room], Awaitable[Any]]) -> dict[str, dict[str, Any]]:
    """Run fn for every room concurrently. One failing room never fails the rest."""

    async def one(room: Room) -> dict[str, Any]:
        try:
            result = await asyncio.wait_for(fn(room), ROOM_TIMEOUT)
        except (VLCError, TimeoutError) as e:
            error = str(e) or "timeout"
            log.warning("room %s: %s", room.id, error)
            return {"ok": False, "error": error}
        except Exception as e:  # noqa: BLE001 - report, never crash the fan-out
            log.exception("room %s: unexpected error", room.id)
            return {"ok": False, "error": f"internal error ({type(e).__name__})"}
        out: dict[str, Any] = {"ok": True}
        if isinstance(result, dict):
            out.update(result)
        return out

    results = await asyncio.gather(*(one(r) for r in targets))
    return {room.id: res for room, res in zip(targets, results, strict=True)}
