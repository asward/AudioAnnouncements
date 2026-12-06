"""Minimal client for VLC's HTTP interface (/requests/status.json)."""

from __future__ import annotations

from typing import Any

import httpx

from .config import Room

CALL_TIMEOUT = 2.0
# VLC's volume scale: 256 is 100 %, 512 is the 200 % maximum.
VLC_FULL_VOLUME = 256


class VLCError(Exception):
    pass


class VLC:
    def __init__(self, room: Room, client: httpx.AsyncClient) -> None:
        self.room = room
        self.client = client

    async def command(self, command: str | None = None, **params: Any) -> dict[str, Any]:
        query: dict[str, Any] = dict(params)
        if command:
            query["command"] = command
        try:
            resp = await self.client.get(
                f"{self.room.vlc_url}/requests/status.json",
                params=query,
                auth=("", self.room.password),
                timeout=CALL_TIMEOUT,
            )
        except httpx.TimeoutException as e:
            raise VLCError("timeout") from e
        except httpx.HTTPError as e:
            raise VLCError(f"unreachable ({type(e).__name__})") from e
        if resp.status_code == 401:
            raise VLCError("VLC rejected the password")
        if resp.status_code != 200:
            raise VLCError(f"VLC returned HTTP {resp.status_code}")
        return resp.json()

    async def status(self) -> dict[str, Any]:
        return await self.command()

    async def play_now(self, url: str) -> None:
        """Clear the playlist, then play url."""
        await self.command("pl_empty")
        await self.command("in_play", input=url)

    async def enqueue(self, url: str) -> None:
        """Add url to the playlist; start it if the room is idle.

        When idle, the playlist only holds finished items (which VLC would replay
        on pl_play), so clear it and play the new item directly.
        """
        status = await self.status()
        if status.get("state") == "playing":
            await self.command("in_enqueue", input=url)
        else:
            await self.play_now(url)

    async def stop(self) -> None:
        await self.command("pl_stop")
        await self.command("pl_empty")

    async def set_volume(self, level: int) -> None:
        await self.command("volume", val=round(level * VLC_FULL_VOLUME / 100))


def summarize_status(status: dict[str, Any]) -> dict[str, Any]:
    meta = (status.get("information") or {}).get("category", {}).get("meta", {}) or {}
    return {
        "state": status.get("state"),
        "volume": round(int(status.get("volume", 0)) * 100 / VLC_FULL_VOLUME),
        "now_playing": meta.get("title") or meta.get("filename"),
    }
