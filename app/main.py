from __future__ import annotations

import os
import shutil
import zipfile
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import ai
from .store import Store
from .tidal import QUALITIES, Tidal
from .worker import Worker

DATA = Path(os.environ.get("DATA_DIR", "/data"))
DATA.mkdir(parents=True, exist_ok=True)
STATIC = Path(__file__).parent / "static"

store = Store(DATA)
tidal = Tidal(DATA)
ai.init(DATA)
worker = Worker(tidal, store)

app = FastAPI(title="TIDAL → USB")

BITRATES = [128, 192, 256, 320]


def need_login():
    if not tidal.logged_in():
        raise HTTPException(401, "Nicht bei TIDAL angemeldet")


def need_bucket(bid: str) -> dict:
    b = store.bucket(bid)
    if not b:
        raise HTTPException(404, "Bucket nicht gefunden")
    return b


# ---------- auth ----------
@app.get("/api/status")
def status():
    ok = tidal.logged_in()
    return {
        "logged_in": ok,
        "user": tidal.user_info() if ok else None,
        "login": tidal.login_state,
    }


@app.post("/api/login")
def login():
    return tidal.start_login()


@app.post("/api/logout")
def logout():
    tidal.logout()
    return {"ok": True}


# ---------- library ----------
@app.get("/api/library/{kind}")
def library(kind: Literal["albums", "playlists", "artists", "tracks"], refresh: bool = False):
    need_login()
    return tidal.library(kind, refresh)


@app.get("/api/album/{album_id}")
def album(album_id: str):
    need_login()
    return tidal.album_detail(album_id)


@app.get("/api/playlist/{pid}")
def playlist(pid: str):
    need_login()
    return tidal.playlist_detail(pid)


@app.get("/api/artist/{aid}")
def artist(aid: str):
    need_login()
    return tidal.artist_detail(aid)


# ---------- settings ----------
class SettingsIn(BaseModel):
    quality: Literal["low_320k", "high_lossless", "hi_res_lossless"] | None = None


@app.get("/api/settings")
def get_settings():
    return {**store.settings, "qualities": QUALITIES, "bitrates": BITRATES}


@app.put("/api/settings")
def put_settings(s: SettingsIn):
    store.update_settings(**s.model_dump())
    return get_settings()


# ---------- buckets ----------
class AINote(BaseModel):
    headline: str = Field(default="", max_length=200)
    intro: str = Field(default="", max_length=2000)
    prompt: str = Field(default="", max_length=1000)
    mode: str = Field(default="", max_length=20)


class BucketIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    size_bytes: int = Field(gt=0)
    bitrate: int = 320
    ai: AINote | None = None   # set when the bucket was created from AI tips


class BucketPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    size_bytes: int | None = Field(default=None, gt=0)
    bitrate: int | None = None


@app.get("/api/buckets")
def buckets():
    du = shutil.disk_usage(DATA)
    return {
        "buckets": [store.summary(b) | {"busy": worker.active_for(b["id"])} for b in store.buckets()],
        "disk": {"total": du.total, "free": du.free},
    }


@app.post("/api/buckets")
def create_bucket(b: BucketIn):
    if b.bitrate not in BITRATES:
        raise HTTPException(400, "Ungültige Bitrate")
    return store.create_bucket(b.name, b.size_bytes, b.bitrate, b.ai.model_dump() if b.ai else None)


@app.get("/api/buckets/{bid}")
def bucket_detail(bid: str):
    b = need_bucket(bid)
    return store.summary(b) | {"items": store.items(bid), "busy": worker.active_for(bid)}


@app.patch("/api/buckets/{bid}")
def patch_bucket(bid: str, p: BucketPatch):
    need_bucket(bid)
    if p.bitrate is not None and p.bitrate not in BITRATES:
        raise HTTPException(400, "Ungültige Bitrate")
    if p.name and worker.active_for(bid):
        raise HTTPException(409, "Umbenennen nicht möglich, solange Downloads laufen")
    return store.update_bucket(bid, p.name, p.size_bytes, p.bitrate)


@app.delete("/api/buckets/{bid}")
def delete_bucket(bid: str):
    need_bucket(bid)
    if worker.active_for(bid):
        raise HTTPException(409, "Für diesen Bucket laufen noch Downloads")
    store.delete_bucket(bid)
    return {"ok": True}


@app.delete("/api/buckets/{bid}/items/{key}")
def delete_item(bid: str, key: str):
    need_bucket(bid)
    if worker.active_for(bid):
        raise HTTPException(409, "Für diesen Bucket laufen noch Downloads")
    store.remove_item(bid, key)
    return {"ok": True}


@app.get("/api/buckets/{bid}/files")
def bucket_file_list(bid: str):
    """All finished files of the bucket, for syncing to a USB stick from the browser."""
    need_bucket(bid)
    return [{"path": rel, "size": p.stat().st_size}
            for p, rel in store.bucket_files(bid) if not p.name.endswith((".part", ".tmp"))]


@app.get("/api/buckets/{bid}/file")
def bucket_file(bid: str, path: str):
    b = need_bucket(bid)
    root = store.bucket_path(b).resolve()
    f = (root / path).resolve()
    if not f.is_relative_to(root) or not f.is_file():
        raise HTTPException(404, "Datei nicht gefunden")
    return FileResponse(f, media_type="audio/mpeg" if f.suffix.lower() == ".mp3" else None)


class PlaylistIn(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=500)


@app.post("/api/buckets/{bid}/tidal-playlist")
def bucket_to_playlist(bid: str, p: PlaylistIn):
    need_login()
    b = need_bucket(bid)
    if worker.active_for(bid):
        raise HTTPException(409, "Erst wenn die Downloads fertig sind")
    ids = store.track_ids(bid)
    if not ids:
        raise HTTPException(400, "Der Bucket ist leer.")
    try:
        res = tidal.save_playlist(p.title.strip(), p.description.strip(), ids, b.get("tidal_playlist_id"))
    except Exception as e:
        raise HTTPException(502, f"TIDAL hat die Playlist nicht angenommen: {e}")
    store.set_bucket_field(bid, "tidal_playlist_id", res["id"])
    return res


class _Sink:
    """Write-only file object that collects what zipfile writes, so it can be streamed."""

    def __init__(self):
        self.buf = bytearray()

    def write(self, b):
        self.buf += b
        return len(b)

    def flush(self):
        pass

    def take(self) -> bytes:
        out, self.buf = bytes(self.buf), bytearray()
        return out


@app.get("/api/buckets/{bid}/zip")
def bucket_zip(bid: str):
    b = need_bucket(bid)
    files = store.bucket_files(bid)

    def gen():
        sink = _Sink()
        with zipfile.ZipFile(sink, "w", zipfile.ZIP_STORED, allowZip64=True) as z:
            for path, arc in files:
                if path.name.endswith(".part"):
                    continue
                zi = zipfile.ZipInfo.from_file(path, f"{b['folder']}/{arc}")
                zi.compress_type = zipfile.ZIP_STORED
                with open(path, "rb") as src, z.open(zi, "w", force_zip64=True) as dst:
                    while chunk := src.read(1 << 20):
                        dst.write(chunk)
                        yield sink.take()
                yield sink.take()
        yield sink.take()

    from urllib.parse import quote
    fname = quote(f"{b['folder']}.zip")
    return StreamingResponse(gen(), media_type="application/zip",
                             headers={"Content-Disposition": f"attachment; filename*=UTF-8''{fname}"})


# ---------- AI recommendations ----------
class RecommendIn(BaseModel):
    bucket_id: str | None = None          # existing bucket ...
    new_size_bytes: int | None = Field(default=None, gt=0)  # ... or plan for a new, empty one
    new_bitrate: int = 320
    mode: Literal["library", "discover", "mix"] = "library"
    prompt: str = Field(default="", max_length=1000)
    hours: float | None = Field(default=None, gt=0, le=200)


@app.get("/api/ai/status")
def ai_status():
    return {"enabled": ai.enabled(), "model": ai.MODEL, "source": ai.key_source(), "hint": ai.key_hint()}


class KeyIn(BaseModel):
    key: str = Field(min_length=10, max_length=500)


@app.put("/api/ai/key")
def ai_set_key(k: KeyIn):
    try:
        ai.save_key(k.key)
    except ai.AIError as e:
        raise HTTPException(e.status, str(e))
    return ai_status()


@app.delete("/api/ai/key")
def ai_delete_key():
    ai.delete_key()
    return ai_status()


@app.post("/api/ai/recommend")
def ai_recommend(r: RecommendIn):
    need_login()
    if r.bucket_id:
        b = need_bucket(r.bucket_id)
        free, bitrate, name = b["size_bytes"] - store.used(b["id"]), b["bitrate"], b["name"]
        in_bucket = [it["key"] for it in store.items(b["id"])]
    elif r.new_size_bytes:
        if r.new_bitrate not in BITRATES:
            raise HTTPException(400, "Ungültige Bitrate")
        free, bitrate, name, in_bucket = r.new_size_bytes, r.new_bitrate, "neuer, leerer Stick", []
    else:
        raise HTTPException(400, "Bucket oder Größe für einen neuen Bucket angeben")
    budget = int(free / (bitrate * 125 * 1.02))
    if r.hours:
        budget = min(budget, int(r.hours * 3600))
    if budget < 120:
        raise HTTPException(400, "Im Bucket ist kaum noch Platz.")
    lib = {k: tidal.library(k) for k in ("albums", "playlists", "tracks", "artists")}
    try:
        return ai.recommend(lib, r.prompt, budget, in_bucket, name, r.mode, tidal.find) | {"budget": budget}
    except ai.AIError as e:
        raise HTTPException(e.status, str(e))


# ---------- jobs ----------
class ItemRef(BaseModel):
    type: Literal["album", "playlist", "artist", "track"]
    id: str
    title: str = ""
    subtitle: str = ""
    cover: str | None = None


class JobsIn(BaseModel):
    bucket_id: str
    items: list[ItemRef] = Field(min_length=1)


@app.post("/api/jobs")
def create_jobs(j: JobsIn):
    need_login()
    need_bucket(j.bucket_id)
    return [worker.submit(j.bucket_id, it.model_dump()).public() for it in j.items]


@app.get("/api/jobs")
def jobs():
    return sorted((j.public() for j in worker.jobs.values()), key=lambda x: x["created"], reverse=True)


@app.post("/api/jobs/{jid}/cancel")
def cancel_job(jid: str):
    worker.cancel(jid)
    return {"ok": True}


@app.delete("/api/jobs")
def clear_jobs():
    worker.clear_finished()
    return {"ok": True}


# ---------- frontend ----------
app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")
