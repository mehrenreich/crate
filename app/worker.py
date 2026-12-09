"""Background job queue: resolve a selection to tracks, download, convert to MP3, write into a bucket."""
from __future__ import annotations

import os
import queue
import subprocess
import tempfile
import threading
import time
import traceback
import uuid
from dataclasses import dataclass, field
from pathlib import Path

import requests
from tidalapi.media import Track

from .store import Store, safe_name
from .tidal import Tidal, album_year, artist_name, img, paged

http = requests.Session()


@dataclass
class Entry:
    track: Track
    rel: str
    meta: dict


@dataclass
class Job:
    bucket_id: str
    type: str
    item_id: str
    title: str = ""
    subtitle: str = ""
    cover: str | None = None
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:10])
    status: str = "queued"  # queued, resolving, running, done, partial, full, cancelled, error
    total: int = 0
    done: int = 0
    skipped: int = 0
    failed: int = 0
    current: str = ""
    message: str = ""
    errors: list = field(default_factory=list)
    created: float = field(default_factory=time.time)
    finished: float | None = None
    cancel: bool = False

    def public(self) -> dict:
        d = {k: v for k, v in self.__dict__.items() if k != "cancel"}
        d["errors"] = self.errors[-20:]
        return d


def mp3_meta(t: Track, album=None, total_tracks=None) -> dict:
    album = album or t.album
    title = getattr(t, "full_name", None) or t.name
    meta = {
        "title": title,
        "artist": artist_name(t),
        "album": album.name if album else "",
        "album_artist": artist_name(album) if album else artist_name(t),
        "track": f"{t.track_num}/{total_tracks}" if total_tracks else str(t.track_num or ""),
        "disc": str(t.volume_num or 1),
        "duration": t.duration or 0,
    }
    if album and album_year(album):
        meta["date"] = str(album_year(album))
    if getattr(t, "isrc", None):
        meta["TSRC"] = t.isrc
    return meta


def album_rel(album, t: Track) -> str:
    year = album_year(album)
    folder = safe_name(f"{album.name} ({year})" if year else album.name)
    multi = (getattr(album, "num_volumes", 1) or 1) > 1
    num = f"{t.volume_num}-{t.track_num:02d}" if multi else f"{t.track_num:02d}"
    return f"{safe_name(artist_name(album) or artist_name(t))}/{folder}/{num} - {safe_name(getattr(t, 'full_name', None) or t.name, 100)}.mp3"


class Worker:
    def __init__(self, tidal: Tidal, store: Store):
        self.tidal, self.store = tidal, store
        self.q: queue.Queue[Job] = queue.Queue()
        self.jobs: dict[str, Job] = {}
        self._covers: dict[str, bytes | None] = {}
        threading.Thread(target=self._run, daemon=True).start()

    # ---------- API ----------
    def submit(self, bucket_id: str, item: dict) -> Job:
        job = Job(bucket_id=bucket_id, type=item["type"], item_id=str(item["id"]),
                  title=item.get("title", ""), subtitle=item.get("subtitle", ""), cover=item.get("cover"))
        self.jobs[job.id] = job
        self.q.put(job)
        return job

    def cancel(self, job_id: str):
        j = self.jobs.get(job_id)
        if j:
            j.cancel = True
            if j.status == "queued":
                j.status, j.finished = "cancelled", time.time()

    def cancel_bucket(self, bucket_id: str):
        for j in self.jobs.values():
            if j.bucket_id == bucket_id:
                self.cancel(j.id)

    def clear_finished(self):
        for jid in [k for k, j in self.jobs.items() if j.finished]:
            del self.jobs[jid]

    def active_for(self, bucket_id: str) -> bool:
        return any(j.bucket_id == bucket_id and not j.finished for j in self.jobs.values())

    # ---------- processing ----------
    def _run(self):
        while True:
            job = self.q.get()
            if job.cancel:
                continue
            try:
                self._process(job)
            except Exception as e:
                traceback.print_exc()
                job.status, job.message = "error", str(e)
            finally:
                job.finished = job.finished or time.time()
                job.current = ""
                self._covers.clear()
                try:
                    self.tidal.persist()
                except Exception:
                    pass

    def _resolve(self, job: Job) -> list[Entry]:
        s = self.tidal.session
        if job.type == "album":
            a = s.album(job.item_id)
            job.title, job.subtitle, job.cover = a.name, artist_name(a), img(a, 320)
            return self._album_entries(a)
        if job.type == "artist":
            ar = s.artist(job.item_id)
            job.title, job.subtitle, job.cover = ar.name, "Künstler", img(ar, 320, 480)
            entries, seen = [], set()
            for a in ar.get_albums():
                k = (a.name.lower().strip(), album_year(a))
                if k in seen:  # explicit/clean duplicates
                    continue
                seen.add(k)
                entries += self._album_entries(a)
            return entries
        if job.type == "playlist":
            p = s.playlist(job.item_id)
            job.title = p.name
            job.subtitle = getattr(getattr(p, "creator", None), "name", None) or "Playlist"
            job.cover = img(p, 320, 480)
            tracks = [t for t in paged(p.tracks) if isinstance(t, Track)]
            width = max(3, len(str(len(tracks))))
            folder = f"Playlists/{safe_name(p.name)}"
            out = []
            for i, t in enumerate(tracks, 1):
                name = safe_name(f"{artist_name(t)} - {getattr(t, 'full_name', None) or t.name}", 120)
                out.append(Entry(t, f"{folder}/{i:0{width}d} - {name}.mp3", mp3_meta(t)))
            return out
        if job.type == "track":
            t = s.track(job.item_id)
            album = s.album(t.album.id) if t.album else None
            job.title, job.subtitle = getattr(t, "full_name", None) or t.name, artist_name(t)
            job.cover = img(album, 320) if album else None
            rel = album_rel(album, t) if album else f"Titel/{safe_name(artist_name(t) + ' - ' + t.name)}.mp3"
            return [Entry(t, rel, mp3_meta(t, album, album.num_tracks if album else None))]
        raise ValueError(f"Unbekannter Typ {job.type}")

    def _album_entries(self, a) -> list[Entry]:
        tracks = [t for t in a.tracks() if isinstance(t, Track)]
        return [Entry(t, album_rel(a, t), mp3_meta(t, a, a.num_tracks)) for t in tracks]

    def _process(self, job: Job):
        store = self.store
        bucket = store.bucket(job.bucket_id)
        if not bucket:
            raise RuntimeError("Bucket existiert nicht mehr")
        self.tidal.set_quality(store.settings.get("quality", "high_lossless"))

        job.status = "resolving"
        entries = self._resolve(job)
        job.total = len(entries)
        job.status = "running"
        key = f"{job.type}:{job.item_id}"
        store.upsert_item(job.bucket_id, key, {"type": job.type, "id": job.item_id, "title": job.title,
                                               "subtitle": job.subtitle, "cover": job.cover})
        root = store.bucket_path(bucket)
        paths, stopped = [], None
        for e in entries:
            if job.cancel:
                stopped = "cancelled"
                break
            job.current = f"{e.meta['artist']} – {e.meta['title']}"
            if store.has_file(job.bucket_id, e.rel):
                job.skipped += 1
            else:
                bitrate = bucket["bitrate"]
                estimate = int(e.meta["duration"] * bitrate * 125 * 1.02) + 200_000
                if store.used(job.bucket_id) + estimate > bucket["size_bytes"]:
                    stopped = "full"
                    break
                try:
                    if not getattr(e.track, "available", True):
                        raise RuntimeError("Titel ist in TIDAL nicht verfügbar")
                    size = self._download(e, root / e.rel, bitrate)
                    store.add_file(job.bucket_id, e.rel, e.track.id, size)
                except Exception as ex:
                    job.failed += 1
                    job.errors.append({"track": job.current, "error": str(ex)[:300]})
                    job.done += 1
                    continue
            paths.append(e.rel)
            store.set_item_paths(job.bucket_id, key, [e.rel], prune=False)
            job.done += 1

        if stopped:
            store.set_item_paths(job.bucket_id, key, [], prune=False)  # drops the item if it got nothing
            job.status = stopped
            if stopped == "full":
                job.message = "Bucket ist voll – restliche Titel wurden nicht geladen."
        else:
            # full run: release files the item no longer contains (e.g. tracks removed from a playlist)
            store.set_item_paths(job.bucket_id, key, paths, prune=job.failed == 0)
            job.status = "partial" if job.failed else "done"
            if job.failed:
                job.message = f"{job.failed} Titel fehlgeschlagen"
        job.finished = time.time()

    def _cover(self, e: Entry) -> bytes | None:
        album = e.track.album
        if not album:
            return None
        if album.id not in self._covers:
            data = None
            url = img(album, 640, 320)
            if url:
                try:
                    r = http.get(url, timeout=30)
                    if r.ok and r.content:
                        data = r.content
                except Exception:
                    pass
            self._covers[album.id] = data
        return self._covers[album.id]

    def _download(self, e: Entry, dest: Path, bitrate: int) -> int:
        stream = e.track.get_stream()
        manifest = stream.get_stream_manifest()
        if manifest.is_encrypted:
            raise RuntimeError("Stream ist verschlüsselt (DRM) – nicht unterstützt")
        urls = manifest.get_urls()
        if not urls:
            raise RuntimeError("Keine Stream-URL erhalten")
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="tuc-") as tmp:
            src = Path(tmp) / f"src{manifest.file_extension or '.bin'}"
            with open(src, "wb") as f:
                for u in urls:  # DASH: init segment + media segments are concatenated
                    start = f.tell()
                    for attempt in range(3):
                        try:
                            with http.get(u, stream=True, timeout=60) as r:
                                r.raise_for_status()
                                for chunk in r.iter_content(1 << 16):
                                    f.write(chunk)
                            break
                        except requests.RequestException:
                            f.seek(start)
                            f.truncate()
                            if attempt == 2:
                                raise
                            time.sleep(2)
            cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", str(src)]
            cover = self._cover(e)
            if cover:
                cpath = Path(tmp) / "cover.jpg"
                cpath.write_bytes(cover)
                cmd += ["-i", str(cpath), "-map", "0:a:0", "-map", "1:0", "-c:v", "copy",
                        "-disposition:v", "attached_pic",
                        "-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)"]
            else:
                cmd += ["-map", "0:a:0"]
            cmd += ["-map_metadata", "-1", "-c:a", "libmp3lame", "-b:a", f"{bitrate}k", "-ar", "44100",
                    "-id3v2_version", "3", "-write_id3v1", "1"]
            for k, v in e.meta.items():
                if k != "duration" and v:
                    cmd += ["-metadata", f"{k}={v}"]
            out = Path(tmp) / "out.mp3"
            cmd.append(str(out))
            p = subprocess.run(cmd, capture_output=True, text=True)
            if p.returncode != 0:
                raise RuntimeError("ffmpeg: " + (p.stderr.strip().splitlines() or ["Fehler"])[-1])
            tmp_dest = dest.with_name(dest.name + ".part")
            # copy across filesystems if needed, then atomic rename
            with open(out, "rb") as fsrc, open(tmp_dest, "wb") as fdst:
                while chunk := fsrc.read(1 << 20):
                    fdst.write(chunk)
            os.replace(tmp_dest, dest)
        return dest.stat().st_size
