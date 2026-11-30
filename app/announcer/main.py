"""FastAPI app: REST API, trigger URLs, media for VLC, live WebSocket and the PWA."""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import re
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress
from typing import Annotated, Any, Literal
from urllib.parse import quote

import httpx
from fastapi import (
    Depends,
    FastAPI,
    File,
    Form,
    HTTPException,
    Request,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import rooms as rooms_mod
from .config import Room, Settings, load_settings
from .live import PREBUFFER_SECONDS, LiveBusy, LiveManager, LiveSession
from .storage import AUDIO_TYPES, MAX_UPLOAD_BYTES, Storage, StorageError, TooLarge, pick_extension
from .vlc import VLC, summarize_status

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("announcer")

TOKEN_RE = re.compile(r"(token=)[^&\s]+")


class RedactTokens(logging.Filter):
    """Keep ?token=… out of uvicorn's access log."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(TOKEN_RE.sub(r"\1***", a) if isinstance(a, str) else a for a in record.args)
        return True


for _name in ("uvicorn.access", "uvicorn.error"):  # the latter logs WebSocket URLs
    logging.getLogger(_name).addFilter(RedactTokens())
# httpx logs every request URL at INFO, and VLC command URLs can carry MEDIA_TOKEN.
logging.getLogger("httpx").setLevel(logging.WARNING)


# --- request models -----------------------------------------------------------

Targets = str | list[str]


class PlayRequest(BaseModel):
    clip: str
    rooms: Targets = "all"
    mode: Literal["now", "queue"] = "now"


class StopRequest(BaseModel):
    rooms: Targets = "all"


class VolumeRequest(BaseModel):
    rooms: Targets = "all"
    level: int = Field(ge=0, le=100)


# --- app ----------------------------------------------------------------------


def create_app(settings: Settings | None = None, transport: httpx.AsyncBaseTransport | None = None) -> FastAPI:
    settings = settings or load_settings()
    storage = Storage(settings.data_dir)
    live = LiveManager()
    state: dict[str, httpx.AsyncClient] = {}

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        state["client"] = httpx.AsyncClient(transport=transport)
        task = asyncio.create_task(apply_default_volumes())
        log.info("announcer ready: %d room(s), media at %s", len(settings.rooms), settings.media_base_url)
        yield
        task.cancel()
        await state["client"].aclose()

    app = FastAPI(title="Announcer", lifespan=lifespan, docs_url=None, redoc_url=None)

    def vlc(room: Room) -> VLC:
        return VLC(room, state["client"])

    async def apply_default_volumes() -> None:
        targets = [r for r in settings.rooms.values() if r.default_volume is not None]
        if targets:
            await rooms_mod.fan_out(targets, lambda r: vlc(r).set_volume(r.default_volume or 0))

    def media_url(path: str) -> str:
        url = f"{settings.media_base_url}{path}"
        if settings.media_token:
            url += f"?token={quote(settings.media_token)}"
        return url

    def resolve(spec: Targets) -> list[Room]:
        try:
            return rooms_mod.resolve(spec, settings.rooms)
        except rooms_mod.UnknownRoom as e:
            raise HTTPException(400, str(e)) from e

    # --- auth -----------------------------------------------------------------

    def token_ok(given: str | None, expected: str | None) -> bool:
        if not expected:
            return True
        return given is not None and hmac.compare_digest(given.encode(), expected.encode())

    def request_token(request: Request) -> str | None:
        auth = request.headers.get("authorization", "")
        if auth.lower().startswith("bearer "):
            return auth[7:].strip()
        return request.query_params.get("token")

    def require_app_token(request: Request) -> None:
        if not token_ok(request_token(request), settings.app_token):
            raise HTTPException(401, "missing or invalid token", headers={"WWW-Authenticate": "Bearer"})

    def require_media_token(request: Request) -> None:
        if not token_ok(request.query_params.get("token"), settings.media_token):
            raise HTTPException(401, "missing or invalid media token")

    api = [Depends(require_app_token)]

    # --- playback helpers -------------------------------------------------------

    async def play_url(targets: list[Room], url: str, mode: str) -> dict[str, dict[str, Any]]:
        async def one(room: Room) -> None:
            player = vlc(room)
            await (player.play_now(url) if mode == "now" else player.enqueue(url))

        return await rooms_mod.fan_out(targets, one)

    def clip_url(clip: str) -> str:
        path = storage.find_clip(clip)
        if not path:
            raise HTTPException(404, f"no clip named {clip!r}")
        return media_url(f"/media/clips/{path.name}")

    # --- API ------------------------------------------------------------------

    @app.get("/api/rooms", dependencies=api)
    async def list_rooms() -> list[dict[str, Any]]:
        targets = list(settings.rooms.values())
        status = await rooms_mod.fan_out(targets, lambda r: _status(vlc(r)))
        return [{"id": r.id, "name": r.name, **status[r.id]} for r in targets]

    async def _status(player: VLC) -> dict[str, Any]:
        return summarize_status(await player.status())

    @app.get("/api/clips", dependencies=api)
    async def list_clips() -> list[dict[str, Any]]:
        return storage.list_clips()

    @app.post("/api/clips", dependencies=api, status_code=201)
    async def upload_clip(
        file: Annotated[UploadFile, File()],
        name: Annotated[str | None, Form()] = None,
        board: Annotated[str | None, Form()] = None,
    ) -> dict[str, Any]:
        ext, data = await read_upload(file)
        stem = name or (file.filename or "clip").rsplit(".", 1)[0]
        clip = save_or_400(lambda: storage.save_clip(stem, ext, data))
        if board:
            boards = storage.get_boards()
            target = next((b for b in boards["boards"] if b["name"] == board), None)
            if target is None:
                target = {"name": board, "clips": []}
                boards["boards"].append(target)
            target["clips"].append({"clip": clip["id"]})
            storage.put_boards(boards)
        log.info("saved clip %s (%d bytes)", clip["file"], clip["size"])
        return clip

    @app.delete("/api/clips/{clip}", dependencies=api)
    async def delete_clip(clip: str) -> dict[str, Any]:
        if not storage.delete_clip(clip):
            raise HTTPException(404, f"no clip named {clip!r}")
        return {"ok": True}

    @app.get("/api/boards", dependencies=api)
    async def get_boards() -> dict[str, Any]:
        return storage.get_boards()

    @app.put("/api/boards", dependencies=api)
    async def put_boards(request: Request) -> dict[str, Any]:
        try:
            body = await request.json()
        except json.JSONDecodeError as e:
            raise HTTPException(400, "body must be JSON") from e
        return save_or_400(lambda: storage.put_boards(body))

    @app.post("/api/play", dependencies=api)
    async def play(req: PlayRequest) -> dict[str, Any]:
        targets = resolve(req.rooms)
        return {"rooms": await play_url(targets, clip_url(req.clip), req.mode)}

    @app.post("/api/announce", dependencies=api)
    async def announce(
        file: Annotated[UploadFile, File()],
        rooms: Annotated[str, Form()] = "all",
        mode: Annotated[Literal["now", "queue"], Form()] = "now",
    ) -> dict[str, Any]:
        """Play a one-off recording without saving it to the library."""
        targets = resolve(rooms)
        ext, data = await read_upload(file)
        name = save_or_400(lambda: storage.save_temp(ext, data))
        return {"rooms": await play_url(targets, media_url(f"/media/tmp/{name}"), mode)}

    @app.post("/api/stop", dependencies=api)
    async def stop(req: StopRequest) -> dict[str, Any]:
        targets = resolve(req.rooms)
        return {"rooms": await rooms_mod.fan_out(targets, lambda r: vlc(r).stop())}

    @app.post("/api/volume", dependencies=api)
    async def volume(req: VolumeRequest) -> dict[str, Any]:
        targets = resolve(req.rooms)
        return {"rooms": await rooms_mod.fan_out(targets, lambda r: vlc(r).set_volume(req.level))}

    async def read_upload(file: UploadFile) -> tuple[str, bytes]:
        try:
            ext = pick_extension(file.filename, file.content_type)
        except StorageError as e:
            raise HTTPException(415, str(e)) from e
        data = await file.read(MAX_UPLOAD_BYTES + 1)
        if len(data) > MAX_UPLOAD_BYTES:
            raise HTTPException(413, "clip is larger than 20 MB")
        return ext, data

    def save_or_400[T](fn: Callable[[], T]) -> T:
        try:
            return fn()
        except TooLarge as e:
            raise HTTPException(413, str(e)) from e
        except StorageError as e:
            raise HTTPException(400, str(e)) from e

    # --- trigger URLs -----------------------------------------------------------

    async def trigger(request: Request, room: str, action: Callable[[list[Room]], Awaitable[dict]]) -> Response:
        if not token_ok(request_token(request), settings.app_token):
            return trigger_response(request, 401, {"ok": False, "error": "missing or invalid token"})
        try:
            targets = rooms_mod.resolve(room, settings.rooms)
        except rooms_mod.UnknownRoom as e:
            return trigger_response(request, 404, {"ok": False, "error": str(e)})
        try:
            results = await action(targets)
        except HTTPException as e:
            return trigger_response(request, e.status_code, {"ok": False, "error": e.detail})
        any_ok = any(r["ok"] for r in results.values())
        summary = {rid: "ok" if r["ok"] else r["error"] for rid, r in results.items()}
        return trigger_response(request, 200 if any_ok else 502, {"ok": any_ok, "rooms": summary})

    def trigger_response(request: Request, status: int, body: dict[str, Any]) -> Response:
        accept = request.headers.get("accept", "")
        if "text/plain" in accept and "application/json" not in accept:
            if "rooms" in body:
                text = ", ".join(f"{rid}: {res}" for rid, res in body["rooms"].items())
            else:
                text = f"error: {body.get('error')}"
            return PlainTextResponse(text + "\n", status_code=status)
        return JSONResponse(body, status_code=status)

    @app.get("/t/{room}/stop")
    async def trigger_stop(request: Request, room: str) -> Response:
        return await trigger(request, room, lambda t: rooms_mod.fan_out(t, lambda r: vlc(r).stop()))

    @app.get("/t/{room}/{clip}")
    async def trigger_play(request: Request, room: str, clip: str, mode: Literal["now", "queue"] = "now") -> Response:
        return await trigger(request, room, lambda t: play_url(t, clip_url(clip), mode))

    # --- media for VLC ------------------------------------------------------------

    def audio_file(path: Any) -> FileResponse:
        if path is None:
            raise HTTPException(404, "not found")
        return FileResponse(path, media_type=AUDIO_TYPES.get(path.suffix[1:], "application/octet-stream"))

    @app.get("/media/clips/{name}", dependencies=[Depends(require_media_token)])
    async def media_clip(name: str) -> FileResponse:
        return audio_file(storage.find_clip(name))

    @app.get("/media/tmp/{name}", dependencies=[Depends(require_media_token)])
    async def media_temp(name: str) -> FileResponse:
        return audio_file(storage.find_temp(name))

    @app.get("/media/live/{session_id}.wav", dependencies=[Depends(require_media_token)])
    async def media_live(session_id: str) -> StreamingResponse:
        session = live.get(session_id)
        if not session:
            raise HTTPException(404, "no such live session")
        return StreamingResponse(
            session.stream(),
            media_type="audio/wav",
            headers={"Cache-Control": "no-store", "Accept-Ranges": "none"},
        )

    # --- live push-to-talk --------------------------------------------------------

    @app.websocket("/ws/live")
    async def ws_live(ws: WebSocket) -> None:
        if not token_ok(ws.query_params.get("token"), settings.app_token):
            await ws.close(code=4401, reason="missing or invalid token")
            return
        await ws.accept()
        try:
            targets = rooms_mod.resolve(ws.query_params.get("rooms", ""), settings.rooms)
        except rooms_mod.UnknownRoom as e:
            await ws.send_json({"type": "error", "error": str(e)})
            await ws.close(code=4400)
            return
        try:
            start = json.loads(await asyncio.wait_for(ws.receive_text(), 10))
            sample_rate = int(start.get("sampleRate", 16000))
            channels = int(start.get("channels", 1))
            if start.get("type") != "start" or not 8000 <= sample_rate <= 48000 or channels not in (1, 2):
                raise ValueError
        except (TimeoutError, ValueError, TypeError, AttributeError, KeyError):
            await ws.send_json({"type": "error", "error": "expected {type: 'start', sampleRate, channels}"})
            await ws.close(code=4400)
            return
        except WebSocketDisconnect:
            return
        try:
            session = live.start([r.id for r in targets], sample_rate, channels)
        except LiveBusy as e:
            await ws.send_json({"type": "error", "error": str(e), "busy": True})
            await ws.close(code=4409, reason="busy")
            return
        await ws.send_json({"type": "started", "session": session.id, "rooms": session.room_ids})
        await run_live_session(ws, session, targets)

    async def run_live_session(ws: WebSocket, session: LiveSession, targets: list[Room]) -> None:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + settings.live_max_seconds
        play_task: asyncio.Task[None] | None = None
        connected = True
        reason = "stopped"

        def start_playback() -> asyncio.Task[None]:
            return asyncio.create_task(play_live(ws, session, targets))

        try:
            while True:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    reason = "time limit reached"
                    break
                try:
                    msg = await asyncio.wait_for(ws.receive(), remaining)
                except TimeoutError:
                    reason = "time limit reached"
                    break
                if msg["type"] == "websocket.disconnect":
                    connected = False
                    break
                if msg.get("bytes"):
                    session.push(msg["bytes"])
                    if play_task is None and session.buffered_seconds >= PREBUFFER_SECONDS:
                        play_task = start_playback()
                elif msg.get("text"):
                    try:
                        if json.loads(msg["text"]).get("type") == "stop":
                            break
                    except (json.JSONDecodeError, AttributeError):
                        pass
        finally:
            if play_task is None and session.backlog:
                play_task = start_playback()  # a short burst: VLC gets it all at once
            live.finish(session)
        if play_task:
            await play_task
        if connected:
            with suppress(WebSocketDisconnect, RuntimeError):
                await ws.send_json({"type": "stopped", "reason": reason})
                await ws.close()

    async def play_live(ws: WebSocket, session: LiveSession, targets: list[Room]) -> None:
        url = media_url(f"/media/live/{session.id}.wav")
        chime = storage.find_clip(settings.live_chime) if settings.live_chime else None
        chime_url = media_url(f"/media/clips/{chime.name}") if chime else None

        async def one(room: Room) -> None:
            player = vlc(room)
            if chime_url:
                await player.play_now(chime_url)
                await player.command("in_enqueue", input=url)
            else:
                await player.play_now(url)

        results = await rooms_mod.fan_out(targets, one)
        with suppress(WebSocketDisconnect, RuntimeError):
            await ws.send_json({"type": "playing", "rooms": results})

    # --- PWA ----------------------------------------------------------------------

    def render_index(room: str) -> HTMLResponse:
        html = (settings.web_dir / "index.html").read_text()
        return HTMLResponse(html.replace("__ROOM__", room), headers={"Cache-Control": "no-cache"})

    @app.get("/", include_in_schema=False)
    async def index() -> HTMLResponse:
        return render_index("")

    @app.get("/r/{room}", include_in_schema=False)
    async def room_index(room: str) -> HTMLResponse:
        if room != "all" and room not in settings.rooms:
            raise HTTPException(404, "unknown room")
        return render_index(room)

    @app.get("/manifest.webmanifest", include_in_schema=False)
    async def manifest(room: str = "") -> JSONResponse:
        data = json.loads((settings.web_dir / "manifest.webmanifest").read_text())
        if room == "all" or room in settings.rooms:
            label = "All rooms" if room == "all" else settings.rooms[room].name
            data["id"] = data["start_url"] = f"/r/{room}"
            data["name"] = f"{data['name']} · {label}"
            data["short_name"] = label
        return JSONResponse(data, media_type="application/manifest+json")

    @app.get("/healthz", include_in_schema=False)
    async def healthz() -> dict[str, bool]:
        return {"ok": True}

    app.mount("/", StaticFiles(directory=settings.web_dir), name="web")
    return app
