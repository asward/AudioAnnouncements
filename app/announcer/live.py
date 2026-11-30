"""Live push-to-talk: PCM in over a WebSocket, an endless WAV out to every VLC."""

from __future__ import annotations

import asyncio
import logging
import secrets
import struct
from collections.abc import AsyncIterator

log = logging.getLogger("announcer.live")

PREBUFFER_SECONDS = 0.3  # buffer this much before telling VLC to play
GRACE_SECONDS = 10.0  # keep a finished session around so late fetches still get its audio
SUBSCRIBER_QUEUE_FRAMES = 100  # ~4 s of 40 ms frames; oldest dropped when full
MAX_BACKLOG_SECONDS = 120  # hard cap on the in-memory replay buffer


class LiveBusy(Exception):
    pass


def wav_header(sample_rate: int, channels: int, bits: int = 16) -> bytes:
    """44-byte WAV header with unknown (0xFFFFFFFF) sizes, for streaming."""
    block_align = channels * bits // 8
    return (
        b"RIFF"
        + struct.pack("<I", 0xFFFFFFFF)
        + b"WAVEfmt "
        + struct.pack("<IHHIIHH", 16, 1, channels, sample_rate, sample_rate * block_align, block_align, bits)
        + b"data"
        + struct.pack("<I", 0xFFFFFFFF)
    )


class LiveSession:
    def __init__(self, room_ids: list[str], sample_rate: int, channels: int) -> None:
        self.id = secrets.token_urlsafe(12)
        self.room_ids = room_ids
        self.sample_rate = sample_rate
        self.channels = channels
        self.bytes_per_second = sample_rate * channels * 2
        self.header = wav_header(sample_rate, channels)
        # Everything said so far. A late subscriber (e.g. after a chime) hears it
        # all from the start instead of joining mid-sentence.
        self.backlog = bytearray()
        self.subscribers: set[asyncio.Queue[bytes | None]] = set()
        self.closed = False

    @property
    def buffered_seconds(self) -> float:
        return len(self.backlog) / self.bytes_per_second

    def push(self, frame: bytes) -> None:
        if self.closed or not frame:
            return
        if len(frame) % 2:
            frame = frame[:-1]  # keep 16-bit samples aligned
        if len(self.backlog) < MAX_BACKLOG_SECONDS * self.bytes_per_second:
            self.backlog.extend(frame)
        for queue in self.subscribers:
            _put_dropping_oldest(queue, frame)

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        for queue in self.subscribers:
            _put_dropping_oldest(queue, None)

    async def stream(self) -> AsyncIterator[bytes]:
        """Body of one HTTP subscriber: header, backlog, then live frames."""
        queue: asyncio.Queue[bytes | None] = asyncio.Queue(SUBSCRIBER_QUEUE_FRAMES)
        # No await between snapshot and subscribe, so no frame is lost or doubled.
        backlog = bytes(self.backlog)
        if not self.closed:
            self.subscribers.add(queue)
        try:
            yield self.header + backlog
            if self.closed:
                return
            while (frame := await queue.get()) is not None:
                yield frame
        finally:
            self.subscribers.discard(queue)


def _put_dropping_oldest(queue: asyncio.Queue[bytes | None], item: bytes | None) -> None:
    while True:
        try:
            queue.put_nowait(item)
            return
        except asyncio.QueueFull:
            queue.get_nowait()


class LiveManager:
    """Allows one live session at a time."""

    def __init__(self) -> None:
        self.active: LiveSession | None = None
        self.sessions: dict[str, LiveSession] = {}

    def start(self, room_ids: list[str], sample_rate: int, channels: int) -> LiveSession:
        if self.active is not None:
            raise LiveBusy("someone else is already live")
        session = LiveSession(room_ids, sample_rate, channels)
        self.active = session
        self.sessions[session.id] = session
        log.info("live session started for %s", ",".join(room_ids))
        return session

    def get(self, session_id: str) -> LiveSession | None:
        return self.sessions.get(session_id)

    def finish(self, session: LiveSession) -> None:
        session.close()
        if self.active is session:
            self.active = None
        log.info("live session ended after %.1f s of audio", session.buffered_seconds)
        asyncio.get_running_loop().call_later(GRACE_SECONDS, self.sessions.pop, session.id, None)
