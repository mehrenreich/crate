"""AI recommendations: Claude picks what to put on the stick today, from the user's own TIDAL library."""
from __future__ import annotations

import json
import os
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import anthropic

MODEL = "claude-opus-5-5"
MAX_ALBUMS = 3000
MAX_PLAYLISTS = 500
MAX_TRACKS = 2000
MAX_ARTISTS = 1000

SYSTEM = """Du bist ein Musik-Kurator für Autofahrten. Du stellst zusammen, was heute auf einen USB-Stick fürs Auto geladen wird. \
Grundlage ist die persönliche TIDAL-Sammlung des Nutzers, die unten aufgelistet ist.

Es gibt zwei Arten von Vorschlägen; welche erlaubt sind, sagt der Modus in der Nachricht des Nutzers:
- `picks`: Einträge aus der Sammlung – Alben, Playlists, Lieblingstitel. Verwende nur Schlüssel (z. B. `album:123`), die exakt in der Liste stehen; erfinde nie welche.
- `discoveries`: Musik, die NICHT in der Sammlung steht, aber zum Geschmack passt, der aus der Sammlung spricht. \
Gib `kind` (`album` oder `track`), den Künstler und den Titel exakt so an, wie sie bei Streamingdiensten heißen (ohne Zusätze wie „Deluxe“ oder „Remastered“, außer sie gehören fest zum Titel). \
Schlage nur Veröffentlichungen vor, bei denen du sicher bist, dass es sie gibt; sie werden auf TIDAL gesucht, und nicht Gefundenes fällt weg. \
Mische Bekanntes aus dem Umfeld der Lieblingskünstler mit ein paar mutigeren Funden. Nichts vorschlagen, was schon in der Sammlung steht.

So gehst du vor:
- Richte dich nach dem Wunsch des Nutzers. Ohne konkreten Wunsch beziehe Wochentag, Tageszeit und Jahreszeit ein \
(z. B. Montagmorgen-Pendeln, Freitagabend, Winter, Sommer-Roadtrip).
- Halte das Zeitbudget ein: Die Summe der Spieldauern darf es nicht überschreiten. Nutze es gut aus (etwa 80–100 %), solange die Auswahl zum Wunsch passt. \
Bei sehr großem Budget gilt: lieber stimmig als randvoll. Für Entdeckungen schätze die Spieldauer (Album meist 35–60 Minuten, Titel 3–5 Minuten).
- Höchstens 60 Einträge insgesamt. Für viel Spielzeit wähle eher ganze Alben und Playlists statt vieler Einzeltitel.
- Sorge für einen guten Spannungsbogen und etwas Abwechslung, aber bleib beim gewünschten Gefühl.
- Was bereits im Bucket liegt, wählst du nicht erneut aus; du darfst es aber in der Einleitung erwähnen.
- Begründungen: ein kurzer, persönlicher Satz pro Auswahl, warum sie heute passt; bei Entdeckungen gern mit Bezug zu etwas aus der Sammlung. Kein Marketing-Ton.
- Schreib auf Deutsch, locker und knapp. Die Überschrift ist ein kurzer, griffiger Titel für die Zusammenstellung (max. 6 Wörter)."""

SCHEMA = {
    "type": "object",
    "properties": {
        "headline": {"type": "string"},
        "intro": {"type": "string"},
        "picks": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"key": {"type": "string"}, "reason": {"type": "string"}},
                "required": ["key", "reason"],
                "additionalProperties": False,
            },
        },
        "discoveries": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": ["album", "track"]},
                    "artist": {"type": "string"},
                    "title": {"type": "string"},
                    "reason": {"type": "string"},
                },
                "required": ["kind", "artist", "title", "reason"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["headline", "intro", "picks", "discoveries"],
    "additionalProperties": False,
}

MODES = {
    "library": "Modus: nur aus der Sammlung. `discoveries` bleibt leer.",
    "discover": "Modus: Neues entdecken. Nur `discoveries`, `picks` bleibt leer.",
    "mix": "Modus: Mix. Etwa die Hälfte der Spielzeit aus der Sammlung (`picks`), die andere Hälfte Neues (`discoveries`).",
}

WEEKDAYS = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"]
SEASONS = {12: "Winter", 1: "Winter", 2: "Winter", 3: "Frühling", 4: "Frühling", 5: "Frühling",
           6: "Sommer", 7: "Sommer", 8: "Sommer", 9: "Herbst", 10: "Herbst", 11: "Herbst"}


class AIError(Exception):
    def __init__(self, msg: str, status: int = 502):
        super().__init__(msg)
        self.status = status


# ---------- API key (entered in the UI, or from the environment) ----------
_secrets_file: Path | None = None


def init(data_dir: Path):
    global _secrets_file
    _secrets_file = data_dir / "secrets.json"


def _stored_key() -> str | None:
    if _secrets_file and _secrets_file.exists():
        try:
            return json.loads(_secrets_file.read_text()).get("anthropic_api_key") or None
        except (OSError, json.JSONDecodeError):
            return None
    return None


def key_source() -> str | None:
    if _stored_key():
        return "ui"
    if os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"):
        return "env"
    return None


def key_hint() -> str | None:
    k = _stored_key() or os.environ.get("ANTHROPIC_API_KEY")
    return f"…{k[-4:]}" if k and len(k) > 8 else None


def enabled() -> bool:
    return key_source() is not None


def _client(key: str | None = None) -> anthropic.Anthropic:
    key = key or _stored_key()
    # a key from the UI wins; otherwise the SDK resolves credentials from the environment
    return anthropic.Anthropic(api_key=key) if key else anthropic.Anthropic()


def save_key(key: str):
    """Check the key with a free Models API call, then store it (readable by the owner only)."""
    key = key.strip()
    if not key.startswith("sk-ant-"):
        raise AIError("Das sieht nicht nach einem Anthropic-API-Key aus (beginnt mit „sk-ant-“).", 400)
    try:
        _client(key).models.retrieve(MODEL)
    except anthropic.AuthenticationError:
        raise AIError("Der Key wurde von Anthropic abgelehnt – bitte prüfen.", 400)
    except anthropic.PermissionDeniedError:
        raise AIError(f"Der Key hat keinen Zugriff auf {MODEL}.", 400)
    except anthropic.APIStatusError as e:
        raise AIError(f"Key konnte nicht geprüft werden ({e.status_code}): {e.message}", 502)
    except anthropic.APIConnectionError:
        raise AIError("Anthropic ist gerade nicht erreichbar (Netzwerkfehler).", 502)
    tmp = _secrets_file.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"anthropic_api_key": key}, f)
    os.replace(tmp, _secrets_file)


def delete_key():
    if _secrets_file:
        _secrets_file.unlink(missing_ok=True)


def _mins(sec) -> int:
    return max(1, round((sec or 0) / 60))


def library_text(lib: dict[str, list[dict]]) -> str:
    """Compact, deterministic library listing (kept stable so it can be prompt-cached)."""
    out = ["# Sammlung", "", "## Alben (Schlüssel | Titel | Künstler | Jahr | Dauer)"]
    for a in lib["albums"][:MAX_ALBUMS]:
        out.append(f"album:{a['id']} | {a['title']} | {a['subtitle']} | {a.get('year') or '?'} | {_mins(a['duration'])} min")
    out += ["", "## Playlists (Schlüssel | Name | von | Titelanzahl | Dauer)"]
    for p in lib["playlists"][:MAX_PLAYLISTS]:
        out.append(f"playlist:{p['id']} | {p['title']} | {p['subtitle']} | {p.get('tracks') or '?'} | {_mins(p['duration'])} min")
    out += ["", "## Lieblingstitel (Schlüssel | Titel | Künstler | Album | Dauer)"]
    for t in lib["tracks"][:MAX_TRACKS]:
        out.append(f"track:{t['id']} | {t['title']} | {t['subtitle']} | {t.get('album', '')} | {_mins(t['duration'])} min")
    out += ["", "## Gefolgte Künstler (nur als Geschmackshinweis, nicht auswählbar)",
            ", ".join(a["title"] for a in lib["artists"][:MAX_ARTISTS])]
    return "\n".join(out)


def recommend(lib: dict[str, list[dict]], prompt: str, budget_sec: int, in_bucket: list[str],
              bucket_name: str, mode: str = "library", find=None) -> dict:
    """`find(kind, artist, title)` looks a discovery up on TIDAL and returns an item dict or None."""
    if not enabled():
        raise AIError("KI ist nicht eingerichtet: Trag in den Einstellungen einen Anthropic-API-Key ein.", 503)

    items = {f"{x['type']}:{x['id']}": x for k in ("albums", "playlists", "tracks") for x in lib[k]}
    now = datetime.now()
    in_bucket_titles = [f"{items[k]['title']} ({k})" for k in in_bucket if k in items][:300]
    user = "\n".join([
        f"Heute: {WEEKDAYS[now.weekday()]}, {now:%d.%m.%Y}, {now:%H:%M} Uhr ({SEASONS[now.month]}).",
        f"Ziel-Bucket: „{bucket_name}“. Zeitbudget: höchstens {budget_sec // 60} Minuten Musik.",
        "Bereits im Bucket: " + ("; ".join(in_bucket_titles) if in_bucket_titles else "nichts"),
        MODES.get(mode, MODES["library"]),
        "",
        "Wunsch des Nutzers: " + (prompt.strip() or "Kein konkreter Wunsch – überrasch mich passend zu heute."),
    ])

    client = _client()
    try:
        resp = client.beta.messages.create(
            model=MODEL,
            max_tokens=16000,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            output_config={"effort": "medium", "format": {"type": "json_schema", "schema": SCHEMA}},
            system=[
                {"type": "text", "text": SYSTEM},
                {"type": "text", "text": library_text(lib), "cache_control": {"type": "ephemeral", "ttl": "1h"}},
            ],
            messages=[{"role": "user", "content": user}],
        )
    except anthropic.AuthenticationError:
        raise AIError("Der Anthropic-API-Key ist ungültig.", 502)
    except anthropic.RateLimitError:
        raise AIError("Zu viele Anfragen an die KI – bitte gleich nochmal versuchen.", 429)
    except anthropic.APIStatusError as e:
        raise AIError(f"KI-Fehler ({e.status_code}): {e.message}", 502)
    except anthropic.APIConnectionError:
        raise AIError("Die KI ist gerade nicht erreichbar (Netzwerkfehler).", 502)

    if resp.stop_reason == "refusal":
        raise AIError("Die KI hat diese Anfrage abgelehnt. Formuliere den Wunsch bitte anders.", 422)
    if resp.stop_reason == "max_tokens":
        raise AIError("Die Antwort der KI war zu lang. Bitte nochmal versuchen.", 502)
    text = next((b.text for b in resp.content if b.type == "text"), "")
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        raise AIError("Die KI-Antwort war unlesbar. Bitte nochmal versuchen.", 502)

    # library picks: only real keys from the library
    candidates = []
    if mode != "discover":
        candidates += [(items.get(p.get("key")), p.get("reason", ""), False) for p in data.get("picks", [])]
    # discoveries: look each one up on TIDAL (in parallel), drop what isn't found
    disc = data.get("discoveries", [])[:60] if mode != "library" and find else []
    not_found = []
    if disc:
        def look(d):
            try:
                return find(d["kind"], d["artist"], d["title"])
            except Exception:
                return None
        with ThreadPoolExecutor(max_workers=6) as ex:
            found = list(ex.map(look, disc))
        for d, it in zip(disc, found):
            if it is None:
                not_found.append(f"{d['artist']} – {d['title']}")
                continue
            key = f"{it['type']}:{it['id']}"
            candidates.append((items.get(key, it), d.get("reason", ""), key not in items))

    # drop duplicates / already-in-bucket, enforce the time budget
    picks, seen, total = [], set(in_bucket), 0
    for it, reason, new in candidates:
        if not it:
            continue
        key = f"{it['type']}:{it['id']}"
        dur = it.get("duration") or 0
        if key in seen or total + dur > budget_sec:
            continue
        seen.add(key)
        total += dur
        picks.append({**it, "reason": reason, "new": new})

    u = resp.usage
    return {
        "headline": data.get("headline", "Deine Auswahl"),
        "intro": data.get("intro", ""),
        "picks": picks,
        "total_duration": total,
        "not_found": not_found,
        "model": resp.model,
        "usage": {"input": u.input_tokens, "output": u.output_tokens,
                  "cache_read": getattr(u, "cache_read_input_tokens", 0) or 0,
                  "cache_write": getattr(u, "cache_creation_input_tokens", 0) or 0},
    }
