"""Buckets: configured target folders with a size limit, plus a manifest of their contents.

Each file in a bucket is reference-counted by the items (album, playlist, artist, track)
that put it there, so a track shared by an album and a single-track selection is stored once
and only deleted when nothing references it any more.
"""
from __future__ import annotations

import json
import re
import shutil
import threading
import time
import unicodedata
import uuid
from pathlib import Path

_BAD = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def safe_name(s: str, maxlen: int = 80) -> str:
    """File/folder name that is valid on FAT32/exFAT (typical for car USB sticks)."""
    s = unicodedata.normalize("NFC", str(s or ""))
    s = _BAD.sub("_", s)
    s = re.sub(r"\s+", " ", s).strip()
    s = s[:maxlen].rstrip(" .")
    return s or "_"


class Store:
    def __init__(self, data_dir: Path):
        self.data = data_dir
        self.cfg_file = data_dir / "config.json"
        self.man_dir = data_dir / "manifests"
        self.bucket_root = data_dir / "buckets"
        self.man_dir.mkdir(parents=True, exist_ok=True)
        self.bucket_root.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.cfg = {"buckets": [], "settings": {"quality": "high_lossless"}}
        if self.cfg_file.exists():
            self.cfg.update(json.loads(self.cfg_file.read_text()))
        self._manifests: dict[str, dict] = {}

    # ---------- persistence ----------
    @staticmethod
    def _write(path: Path, data):
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1))
        tmp.replace(path)

    def _save_cfg(self):
        self._write(self.cfg_file, self.cfg)

    def manifest(self, bid: str) -> dict:
        if bid not in self._manifests:
            f = self.man_dir / f"{bid}.json"
            self._manifests[bid] = json.loads(f.read_text()) if f.exists() else {"items": {}, "files": {}}
        return self._manifests[bid]

    def _save_manifest(self, bid: str):
        self._write(self.man_dir / f"{bid}.json", self.manifest(bid))

    # ---------- settings ----------
    @property
    def settings(self) -> dict:
        return self.cfg["settings"]

    def update_settings(self, **kw):
        with self.lock:
            self.cfg["settings"].update({k: v for k, v in kw.items() if v is not None})
            self._save_cfg()

    # ---------- buckets ----------
    def buckets(self) -> list[dict]:
        return self.cfg["buckets"]

    def bucket(self, bid: str) -> dict | None:
        return next((b for b in self.cfg["buckets"] if b["id"] == bid), None)

    def bucket_path(self, b: dict) -> Path:
        return self.bucket_root / b["folder"]

    def _unique_folder(self, name: str, exclude: str | None = None) -> str:
        base = safe_name(name, 60)
        taken = {b["folder"].lower() for b in self.cfg["buckets"] if b["id"] != exclude}
        folder, i = base, 2
        while folder.lower() in taken:
            folder, i = f"{base} ({i})", i + 1
        return folder

    def create_bucket(self, name: str, size_bytes: int, bitrate: int, ai: dict | None = None) -> dict:
        with self.lock:
            b = {
                "id": uuid.uuid4().hex[:10],
                "name": name.strip() or "Bucket",
                "folder": self._unique_folder(name),
                "size_bytes": int(size_bytes),
                "bitrate": int(bitrate),
                "created": time.time(),
                **({"ai": ai} if ai else {}),
            }
            self.bucket_path(b).mkdir(parents=True, exist_ok=True)
            self.cfg["buckets"].append(b)
            self._save_cfg()
            return b

    def update_bucket(self, bid: str, name=None, size_bytes=None, bitrate=None) -> dict:
        with self.lock:
            b = self.bucket(bid)
            if not b:
                raise KeyError(bid)
            if name and name.strip() != b["name"]:
                folder = self._unique_folder(name, exclude=bid)
                old = self.bucket_path(b)
                b["name"], b["folder"] = name.strip(), folder
                if old.exists():
                    old.rename(self.bucket_path(b))
            if size_bytes:
                b["size_bytes"] = int(size_bytes)
            if bitrate:
                b["bitrate"] = int(bitrate)
            self._save_cfg()
            return b

    def set_bucket_field(self, bid: str, key: str, value):
        with self.lock:
            b = self.bucket(bid)
            if b is not None:
                b[key] = value
                self._save_cfg()

    def track_ids(self, bid: str) -> list[str]:
        """Track IDs of the bucket in the order they were added (item by item, track by track)."""
        m = self.manifest(bid)
        out = []
        for it in sorted(m["items"].values(), key=lambda x: x.get("added", 0)):
            for p in it["paths"]:
                f = m["files"].get(p)
                if f and f["track_id"] not in out:
                    out.append(f["track_id"])
        return out

    def delete_bucket(self, bid: str):
        with self.lock:
            b = self.bucket(bid)
            if not b:
                return
            shutil.rmtree(self.bucket_path(b), ignore_errors=True)
            (self.man_dir / f"{bid}.json").unlink(missing_ok=True)
            self._manifests.pop(bid, None)
            self.cfg["buckets"] = [x for x in self.cfg["buckets"] if x["id"] != bid]
            self._save_cfg()

    def used(self, bid: str) -> int:
        return sum(f["size"] for f in self.manifest(bid)["files"].values())

    def summary(self, b: dict) -> dict:
        m = self.manifest(b["id"])
        return {
            **b,
            "path": str(self.bucket_path(b)),
            "used_bytes": self.used(b["id"]),
            "file_count": len(m["files"]),
            "item_count": len(m["items"]),
        }

    def items(self, bid: str) -> list[dict]:
        m = self.manifest(bid)
        out = []
        for key, it in m["items"].items():
            size = sum(m["files"][p]["size"] for p in it["paths"] if p in m["files"])
            out.append({**{k: v for k, v in it.items() if k != "paths"}, "key": key,
                        "file_count": len(it["paths"]), "size": size})
        return sorted(out, key=lambda x: x.get("added", 0), reverse=True)

    # ---------- files ----------
    def has_file(self, bid: str, rel: str) -> bool:
        b = self.bucket(bid)
        return rel in self.manifest(bid)["files"] and (self.bucket_path(b) / rel).exists()

    def add_file(self, bid: str, rel: str, track_id: str, size: int):
        with self.lock:
            m = self.manifest(bid)
            m["files"][rel] = {"track_id": str(track_id), "size": int(size), "refs": []}
            self._save_manifest(bid)

    def upsert_item(self, bid: str, key: str, info: dict):
        with self.lock:
            m = self.manifest(bid)
            it = m["items"].setdefault(key, {"paths": [], "added": time.time()})
            it.update(info)
            it["updated"] = time.time()
            self._save_manifest(bid)

    def set_item_paths(self, bid: str, key: str, paths: list[str], prune: bool):
        """Attach `paths` to the item. With prune, paths the item no longer contains are released."""
        with self.lock:
            m = self.manifest(bid)
            it = m["items"].get(key)
            if it is None:
                return
            old = list(it["paths"])
            new = list(dict.fromkeys(paths if prune else old + paths))
            for p in new:
                f = m["files"].get(p)
                if f is not None and key not in f["refs"]:
                    f["refs"].append(key)
            it["paths"] = [p for p in new if p in m["files"]]
            for p in set(old) - set(new):
                self._release(bid, p, key)
            if not it["paths"]:
                del m["items"][key]
            self._save_manifest(bid)

    def remove_item(self, bid: str, key: str):
        with self.lock:
            m = self.manifest(bid)
            it = m["items"].pop(key, None)
            if it:
                for p in it["paths"]:
                    self._release(bid, p, key)
            self._save_manifest(bid)

    def _release(self, bid: str, rel: str, key: str):
        m = self.manifest(bid)
        f = m["files"].get(rel)
        if not f:
            return
        if key in f["refs"]:
            f["refs"].remove(key)
        if f["refs"]:
            return
        del m["files"][rel]
        root = self.bucket_path(self.bucket(bid))
        path = root / rel
        path.unlink(missing_ok=True)
        # remove now-empty folders (incl. leftover cover images)
        d = path.parent
        while d != root and d.exists():
            if any(p.suffix.lower() != ".jpg" for p in d.iterdir()):
                break
            shutil.rmtree(d, ignore_errors=True)
            d = d.parent

    def bucket_files(self, bid: str) -> list[tuple[Path, str]]:
        root = self.bucket_path(self.bucket(bid))
        return sorted((p, p.relative_to(root).as_posix()) for p in root.rglob("*") if p.is_file())
