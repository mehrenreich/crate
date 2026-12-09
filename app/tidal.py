"""TIDAL session handling and library access (via tidalapi)."""
from __future__ import annotations

import json
import re
import unicodedata
import threading
import time
from pathlib import Path

import tidalapi
from tidalapi.album import Album
from tidalapi.media import Quality, Track
from tidalapi.playlist import UserPlaylist

QUALITIES = {
    "low_320k": "AAC 320 kbit/s",
    "high_lossless": "FLAC 16 bit / 44.1 kHz (empfohlen)",
    "hi_res_lossless": "FLAC Hi-Res (bis 24 bit / 192 kHz)",
}


def img(obj, *dims) -> str | None:
    for d in dims:
        try:
            return obj.image(d)
        except Exception:
            continue
    return None


def artist_name(obj) -> str:
    try:
        if getattr(obj, "artist", None) is not None and obj.artist.name:
            return obj.artist.name
        return ", ".join(a.name for a in (obj.artists or []))
    except Exception:
        return ""


def album_year(a) -> int | None:
    for attr in ("release_date", "tidal_release_date"):
        d = getattr(a, attr, None)
        if d:
            return d.year
    return getattr(a, "year", None)


def ser_album(a) -> dict:
    return {
        "type": "album",
        "id": str(a.id),
        "title": a.name,
        "subtitle": artist_name(a),
        "year": album_year(a),
        "tracks": a.num_tracks,
        "duration": a.duration or 0,
        "explicit": bool(getattr(a, "explicit", False)),
        "cover": img(a, 320),
    }


def ser_playlist(p) -> dict:
    creator = getattr(getattr(p, "creator", None), "name", None)
    return {
        "type": "playlist",
        "id": str(p.id),
        "title": p.name,
        "subtitle": creator or "Playlist",
        "tracks": p.num_tracks,
        "duration": p.duration or 0,
        "cover": img(p, 320, 480),
    }


def ser_artist(a) -> dict:
    return {
        "type": "artist",
        "id": str(a.id),
        "title": a.name,
        "subtitle": "Künstler",
        "cover": img(a, 320, 480, 160),
    }


def ser_track(t) -> dict:
    return {
        "type": "track",
        "id": str(t.id),
        "title": getattr(t, "full_name", None) or t.name,
        "subtitle": artist_name(t),
        "album": t.album.name if t.album else "",
        "duration": t.duration or 0,
        "track_num": t.track_num,
        "volume_num": t.volume_num,
        "available": bool(getattr(t, "available", True)),
        "cover": img(t.album, 320) if t.album else None,
    }


def norm(s: str) -> str:
    """Loose form of a title/artist for matching search results ('(Remastered 2011)', accents, punctuation)."""
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower()
    s = re.sub(r"[\(\[].*?[\)\]]", " ", s)               # drop bracketed additions
    s = re.sub(r"\s+-\s+.*(remaster|version|edit|mix|live|deluxe).*$", " ", s)
    s = s.replace("&", " and ")
    s = re.sub(r"[^a-z0-9]+", " ", s)
    return re.sub(r"^the ", "", s.strip())


def paged(fn, page: int = 100, cap: int = 10000) -> list:
    out, off = [], 0
    while off < cap:
        chunk = fn(limit=page, offset=off)
        out.extend(chunk)
        if len(chunk) < page:
            break
        off += page
    return out


class Tidal:
    def __init__(self, data_dir: Path):
        self.file = data_dir / "session.json"
        self.session = tidalapi.Session()
        self.login_state: dict | None = None
        self._cache: dict[str, tuple[float, list]] = {}
        self._lock = threading.Lock()
        self._load()

    # ---------- session ----------
    def _load(self):
        if not self.file.exists():
            return
        try:
            d = json.loads(self.file.read_text())
            self.session.load_oauth_session(
                d["token_type"], d["access_token"], d.get("refresh_token"), d.get("expiry_time")
            )
        except Exception as e:  # token invalid etc.
            print("Konnte gespeicherte TIDAL-Session nicht laden:", e)

    def persist(self):
        s = self.session
        if not s.access_token:
            return
        d = {
            "token_type": s.token_type,
            "access_token": s.access_token,
            "refresh_token": s.refresh_token,
            "expiry_time": s.expiry_time.isoformat() if s.expiry_time else None,
        }
        tmp = self.file.with_suffix(".tmp")
        tmp.write_text(json.dumps(d))
        tmp.replace(self.file)

    def logged_in(self) -> bool:
        try:
            return bool(self.session.check_login())
        except Exception:
            return False

    def user_info(self) -> dict | None:
        u = getattr(self.session, "user", None)
        if not u:
            return None
        name = " ".join(x for x in [getattr(u, "first_name", None), getattr(u, "last_name", None)] if x)
        return {"id": u.id, "name": name or getattr(u, "username", None) or getattr(u, "email", "") or str(u.id)}

    def start_login(self) -> dict:
        if self.login_state and self.login_state.get("status") == "pending" and self.login_state["expires"] > time.time():
            return self.login_state
        login, future = self.session.login_oauth()
        url = login.verification_uri_complete
        if not url.startswith("http"):
            url = "https://" + url
        state = {"status": "pending", "url": url, "code": login.user_code, "expires": time.time() + login.expires_in}
        self.login_state = state

        def wait():
            try:
                future.result()
                if self.session.check_login():
                    self.persist()
                    self._cache.clear()
                    state["status"] = "done"
                else:
                    state.update(status="error", error="Login fehlgeschlagen")
            except Exception as e:
                state.update(status="error", error=str(e) or "Login abgelaufen")

        threading.Thread(target=wait, daemon=True).start()
        return state

    def logout(self):
        self.file.unlink(missing_ok=True)
        self.session = tidalapi.Session()
        self.login_state = None
        self._cache.clear()

    def set_quality(self, q: str):
        self.session.audio_quality = Quality[q]

    # ---------- library ----------
    def library(self, kind: str, refresh: bool = False) -> list[dict]:
        with self._lock:
            if not refresh and kind in self._cache and time.time() - self._cache[kind][0] < 3600:
                return self._cache[kind][1]
            fav = self.session.user.favorites
            if kind == "albums":
                data = [ser_album(a) for a in paged(fav.albums)]
            elif kind == "artists":
                data = [ser_artist(a) for a in paged(fav.artists)]
            elif kind == "tracks":
                data = [ser_track(t) for t in paged(fav.tracks)]
            elif kind == "playlists":
                seen, data = set(), []
                own = self.session.user.playlists()
                own_ids = {p.id for p in own}
                for p in own + paged(fav.playlists, page=50):
                    if p.id in seen:
                        continue
                    seen.add(p.id)
                    item = ser_playlist(p)
                    item["own"] = p.id in own_ids
                    data.append(item)
            else:
                raise ValueError(kind)
            self._cache[kind] = (time.time(), data)
            self.persist()
            return data

    def find(self, kind: str, artist: str, title: str) -> dict | None:
        """Look up a recommended album/track in the TIDAL catalogue; None unless title and artist match."""
        model, field = (Album, "albums") if kind == "album" else (Track, "tracks")
        res = self.session.search(f"{artist} {title}", models=[model], limit=10)
        nt, na = norm(title), norm(artist)
        if not nt or not na:
            return None
        best, best_score = None, 0
        for c in res.get(field) or []:
            if not getattr(c, "available", True):
                continue
            ct = norm(c.name)
            artists = [norm(a.name) for a in (c.artists or [])] + [norm(artist_name(c))]
            artist_ok = any(a and (a == na or na in a or a in na) for a in artists)
            if not artist_ok:
                continue
            if ct == nt:
                score = 3
            elif len(nt) >= 4 and (ct.startswith(nt) or nt.startswith(ct)) and len(ct) >= 4:
                score = 1
            else:
                continue
            if score > best_score:
                best, best_score = c, score
        if not best:
            return None
        return ser_album(best) if kind == "album" else ser_track(best)

    def save_playlist(self, title: str, description: str, track_ids: list[str],
                      playlist_id: str | None = None) -> dict:
        """Create a playlist in the user's TIDAL account, or replace the contents of the one saved before."""
        pl, updated = None, False
        if playlist_id:
            try:
                pl = self.session.playlist(playlist_id)
                if not isinstance(pl, UserPlaylist):
                    pl = None  # not ours (tidalapi returns own playlists as UserPlaylist)
            except Exception:
                pl = None
        if pl is not None:
            pl.clear()
            pl.edit(title=title, description=description)
            updated = True
        else:
            pl = self.session.user.create_playlist(title, description)
        added = 0
        for i in range(0, len(track_ids), 100):
            added += len(pl.add(track_ids[i:i + 100]) or [])
        self._cache.pop("playlists", None)
        self.persist()
        return {"id": str(pl.id), "url": f"https://tidal.com/playlist/{pl.id}", "added": added,
                "total": len(track_ids), "updated": updated}

    def album_detail(self, album_id: str) -> dict:
        a = self.session.album(album_id)
        d = ser_album(a)
        d["cover"] = img(a, 640, 320)
        d["items"] = [ser_track(t) for t in a.tracks()]
        return d

    def playlist_detail(self, pid: str) -> dict:
        p = self.session.playlist(pid)
        d = ser_playlist(p)
        d["cover"] = img(p, 640, 480, 320)
        d["items"] = [ser_track(t) for t in paged(p.tracks) if isinstance(t, Track)]
        return d

    def artist_detail(self, aid: str) -> dict:
        a = self.session.artist(aid)
        d = ser_artist(a)
        d["cover"] = img(a, 750, 480, 320)

        def safe(fn, **kw):
            try:
                return fn(**kw)
            except Exception:
                return []

        d["albums"] = [ser_album(x) for x in safe(a.get_albums)]
        d["singles"] = [ser_album(x) for x in safe(a.get_ep_singles)]
        d["top_tracks"] = [ser_track(t) for t in safe(a.get_top_tracks, limit=10)]
        return d
