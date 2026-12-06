"""API tests against fake VLC players (no network, no audio)."""

from __future__ import annotations

import json
import struct
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from announcer.config import Room, Settings
from announcer.live import wav_header
from announcer.main import create_app
from announcer.rooms import UnknownRoom, resolve
from announcer.storage import slugify

WEB_DIR = Path(__file__).resolve().parents[1] / "web"
TOKEN = "secret"


class FakeVLC:
    """Records commands per room; rooms in `offline` raise a connect error."""

    def __init__(self) -> None:
        self.calls: dict[str, list[dict[str, str]]] = {}
        self.state: dict[str, str] = {}
        self.offline: set[str] = set()

    def handler(self, request: httpx.Request) -> httpx.Response:
        host = request.url.host
        if host in self.offline:
            raise httpx.ConnectError("offline", request=request)
        params = dict(request.url.params)
        self.calls.setdefault(host, []).append(params)
        cmd = params.get("command")
        if cmd == "in_play":
            self.state[host] = "playing"
        elif cmd in ("pl_stop", "pl_empty"):
            self.state[host] = "stopped"
        return httpx.Response(200, json={"state": self.state.get(host, "stopped"), "volume": 256})

    def commands(self, host: str) -> list[str | None]:
        return [c.get("command") for c in self.calls.get(host, [])]


@pytest.fixture
def fake() -> FakeVLC:
    return FakeVLC()


def make_settings(data_dir: Path, **overrides: object) -> Settings:
    rooms = {
        rid: Room(id=rid, name=rid.title(), vlc_url=f"http://{rid}:8081", password="pw")
        for rid in ("kitchen", "office")
    }
    values: dict[str, object] = {
        "rooms": rooms,
        "data_dir": data_dir,
        "web_dir": WEB_DIR,
        "media_base_url": "http://192.168.1.20:8080",
        "app_token": TOKEN,
        "media_token": None,
        "live_chime": None,
        "live_max_seconds": 60,
    }
    values.update(overrides)
    return Settings(**values)  # type: ignore[arg-type]


def make_client(fake: FakeVLC, settings: Settings) -> TestClient:
    app = create_app(settings, transport=httpx.MockTransport(fake.handler))
    return TestClient(app, headers={"Authorization": f"Bearer {TOKEN}"})


@pytest.fixture
def client(tmp_path: Path, fake: FakeVLC):
    with make_client(fake, make_settings(tmp_path)) as c:
        yield c


def upload(client: TestClient, name: str = "Door Bell!", ext: str = "mp3", **form: str) -> dict:
    res = client.post("/api/clips", files={"file": (f"x.{ext}", b"ID3fake", "audio/mpeg")}, data={"name": name, **form})
    assert res.status_code == 201, res.text
    return res.json()


def test_resolve_targets() -> None:
    rooms = {r: Room(r, r, "http://x", "") for r in ("a", "b")}
    assert [r.id for r in resolve("all", rooms)] == ["a", "b"]
    assert [r.id for r in resolve("b,a", rooms)] == ["b", "a"]
    assert [r.id for r in resolve(["a"], rooms)] == ["a"]
    with pytest.raises(UnknownRoom):
        resolve("c", rooms)


def test_slugify_blocks_traversal() -> None:
    assert slugify("../../etc/passwd") == "etc-passwd"
    assert slugify("Café Bell") == "cafe-bell"


def test_wav_header_is_streaming() -> None:
    header = wav_header(16000, 1)
    assert len(header) == 44
    assert struct.unpack("<I", header[4:8])[0] == 0xFFFFFFFF
    assert struct.unpack("<I", header[40:44])[0] == 0xFFFFFFFF


def test_requires_token(client: TestClient) -> None:
    assert client.get("/api/clips", headers={"Authorization": ""}).status_code == 401
    assert client.get("/t/all/stop", headers={"Authorization": ""}).status_code == 401
    assert client.get(f"/t/all/stop?token={TOKEN}", headers={"Authorization": ""}).status_code == 200


def test_upload_play_and_boards(client: TestClient, fake: FakeVLC) -> None:
    clip = upload(client, board="Main")
    assert clip["id"] == "door-bell"
    assert upload(client)["id"] == "door-bell-2"  # never clobbers
    assert client.get("/api/boards").json() == {"boards": [{"name": "Main", "clips": [{"clip": "door-bell"}]}]}

    # Buttons carry an optional emoji and label; bare ids are still accepted.
    boards = {
        "boards": [{"name": "Main", "clips": [{"clip": "door-bell", "emoji": "🔔", "label": " Door "}, "door-bell-2"]}]
    }
    assert client.put("/api/boards", json=boards).json()["boards"][0]["clips"] == [
        {"clip": "door-bell", "label": "Door", "emoji": "🔔"},
        {"clip": "door-bell-2"},
    ]
    assert (
        client.put("/api/boards", json={"boards": [{"name": "x", "clips": [{"label": "no clip"}]}]}).status_code == 400
    )

    res = client.post("/api/play", json={"clip": "door-bell", "rooms": "all"}).json()
    assert res["rooms"] == {"kitchen": {"ok": True}, "office": {"ok": True}}
    assert fake.commands("kitchen") == ["pl_empty", "in_play"]
    assert fake.calls["kitchen"][1]["input"] == "http://192.168.1.20:8080/media/clips/door-bell.mp3"

    # Queue while playing enqueues instead of interrupting.
    client.post("/api/play", json={"clip": "door-bell-2", "rooms": ["kitchen"], "mode": "queue"})
    assert fake.commands("kitchen")[-2:] == [None, "in_enqueue"]

    assert client.get("/media/clips/door-bell.mp3").content == b"ID3fake"
    assert client.get("/media/clips/..%2F..%2Fetc%2Fpasswd").status_code == 404

    assert client.delete("/api/clips/door-bell").status_code == 200
    assert client.get("/api/boards").json()["boards"][0]["clips"] == [{"clip": "door-bell-2"}]


def test_offline_room_does_not_fail_others(client: TestClient, fake: FakeVLC) -> None:
    upload(client)
    fake.offline.add("office")
    res = client.post("/api/play", json={"clip": "door-bell", "rooms": "kitchen,office"}).json()
    assert res["rooms"]["kitchen"] == {"ok": True}
    assert res["rooms"]["office"]["ok"] is False
    rooms = client.get("/api/rooms").json()
    assert [r["ok"] for r in rooms] == [True, False]


def test_trigger_urls(client: TestClient, fake: FakeVLC) -> None:
    upload(client)
    res = client.get("/t/kitchen/door-bell?mode=now")
    assert res.json() == {"ok": True, "rooms": {"kitchen": "ok"}}
    res = client.get("/t/kitchen/door-bell", headers={"Accept": "text/plain"})
    assert res.text == "kitchen: ok\n"
    assert client.get("/t/kitchen/nope").status_code == 404
    assert client.get("/t/garage/door-bell").status_code == 404
    assert client.get("/t/all/stop").json()["ok"] is True
    assert fake.commands("office")[-2:] == ["pl_stop", "pl_empty"]


def test_volume_and_bad_input(client: TestClient, fake: FakeVLC) -> None:
    client.post("/api/volume", json={"rooms": "kitchen", "level": 50})
    assert fake.calls["kitchen"][-1] == {"command": "volume", "val": "128"}
    assert client.post("/api/volume", json={"rooms": "kitchen", "level": 150}).status_code == 422
    assert client.post("/api/play", json={"clip": "x", "rooms": "garage"}).status_code == 400
    bad = client.post("/api/clips", files={"file": ("x.exe", b"MZ", "application/octet-stream")})
    assert bad.status_code == 415


def test_room_pages_and_manifest(client: TestClient) -> None:
    page = client.get("/r/kitchen").text
    assert 'content="kitchen"' in page and "/manifest.webmanifest?room=kitchen" in page
    assert client.get("/r/garage").status_code == 404
    manifest = client.get("/manifest.webmanifest?room=kitchen").json()
    assert manifest["start_url"] == "/r/kitchen" and manifest["id"] == "/r/kitchen"
    assert client.get("/sw.js").status_code == 200


def test_live_session(client: TestClient, fake: FakeVLC) -> None:
    frame = b"\x01\x00" * 640  # 40 ms of 16 kHz mono s16le
    with client.websocket_connect(f"/ws/live?rooms=kitchen&token={TOKEN}") as ws:
        ws.send_text(json.dumps({"type": "start", "sampleRate": 16000, "channels": 1}))
        started = ws.receive_json()
        assert started["type"] == "started"

        # A second talker is rejected while the first is live.
        with client.websocket_connect(f"/ws/live?rooms=office&token={TOKEN}") as ws2:
            ws2.send_text(json.dumps({"type": "start", "sampleRate": 16000, "channels": 1}))
            assert ws2.receive_json()["busy"] is True

        for _ in range(10):  # 400 ms > prebuffer, so VLC is told to play
            ws.send_bytes(frame)
        assert ws.receive_json() == {"type": "playing", "rooms": {"kitchen": {"ok": True}}}
        url = fake.calls["kitchen"][-1]["input"]
        assert url.endswith(f"/media/live/{started['session']}.wav")

        ws.send_text(json.dumps({"type": "stop"}))
        assert ws.receive_json()["type"] == "stopped"

    # After stop, a late fetch still gets the header plus everything said.
    body = client.get(f"/media/live/{started['session']}.wav").content
    assert body[:4] == b"RIFF" and len(body) == 44 + 10 * len(frame)


def test_media_token(tmp_path: Path, fake: FakeVLC) -> None:
    with make_client(fake, make_settings(tmp_path, media_token="m3dia")) as c:
        upload(c)
        c.post("/api/play", json={"clip": "door-bell", "rooms": "kitchen"})
        assert fake.calls["kitchen"][-1]["input"].endswith("/media/clips/door-bell.mp3?token=m3dia")
        assert c.get("/media/clips/door-bell.mp3").status_code == 401
        assert c.get("/media/clips/door-bell.mp3?token=m3dia").status_code == 200
