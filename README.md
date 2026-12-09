# Crate – TIDAL → USB

Web-App, die deine TIDAL-Sammlung (Alben, Playlists, Künstler, Lieblingstitel) anzeigt.
Ausgewähltes wird heruntergeladen, in MP3 konvertiert (mit ID3v2.3-Tags und eingebettetem Cover)
und in einen **Bucket** geschrieben: einen Ordner mit Größenlimit, den du danach auf den USB-Stick kopierst.

## Start

Voraussetzungen: Docker (mit Compose) und ein eigenes TIDAL-Abo.

```sh
git clone https://github.com/mehrenreich/crate && cd crate
docker compose up -d --build
```

Dann http://localhost:8080 öffnen und mit TIDAL anmelden (Link + Code).
Läuft dein Benutzer nicht mit UID/GID 1000, passe `PUID`/`PGID` in `docker-compose.yml` an, damit dir die Dateien in `./data` gehören.

## Ablauf

1. **Buckets → Neuer Bucket**: Name, Größe (Presets für Stick-Größen) und MP3-Bitrate festlegen.
2. In der Bibliothek Alben, Playlists, Künstler oder einzelne Titel auswählen und **In Bucket laden** klicken.
3. Den Fortschritt unter **Downloads** verfolgen. Ist der Bucket voll, stoppt der Job.
4. In der Bucket-Ansicht **Auf USB-Stick übertragen** klicken (siehe unten), oder den Ordner `./data/buckets/<Name>/` kopieren bzw. als ZIP herunterladen.

## KI-Tipps

Unter **KI-Tipps** beschreibst du die Fahrt oder deine Stimmung, zum Beispiel „Nachtfahrt, eher ruhig“.
Claude (`claude-opus-5-5`) stellt daraus eine Auswahl aus *deiner* Sammlung zusammen, die in den freien Platz des Buckets passt,
und begründet jeden Vorschlag. Wochentag, Uhrzeit und Jahreszeit fließen mit ein.
Drei Modi stehen zur Wahl: **Aus meiner Sammlung**, **Neues entdecken** (Musik, die nicht in deiner Sammlung ist, aber zu deinem Geschmack passt)
und **Mix**. Jede Entdeckung wird auf TIDAL gesucht und nur übernommen, wenn es sie dort gibt. Sie ist dann mit „Neu“ markiert.
Mit dem Ziel **„Neuer Bucket nur aus Tipps“** plant die KI für einen leeren Stick der gewählten Größe.
Ein Klick legt den Bucket dann an (benannt nach dem Titel der Zusammenstellung) und startet die Downloads.

Einrichtung: Trag unter **Einstellungen → KI-Tipps** deinen Anthropic-API-Key ein (aus der Claude Console unter platform.claude.com → API Keys).
Die App prüft den Key und speichert ihn in `data/secrets.json` (nur für den Besitzer lesbar). Alternativ geht `ANTHROPIC_API_KEY` in einer `.env`.
Ein Key aus der UI hat Vorrang. Die Bibliotheksliste wird eine Stunde gecacht, Folgeanfragen sind dadurch günstiger.

## Als TIDAL-Playlist speichern

In der Bucket-Ansicht legt **Als TIDAL-Playlist speichern** eine Playlist mit allen Titeln des Buckets in deinem TIDAL-Konto an,
in der Reihenfolge, in der sie hinzugefügt wurden. Bei Buckets aus KI-Tipps (Abzeichen „✦ KI“) übernimmt sie Titel und Einleitung der KI.
Erneutes Speichern aktualisiert dieselbe Playlist. Wurde sie in TIDAL gelöscht, wird sie neu angelegt.

## Direkt auf den USB-Stick

Der Stick steckt an dem Rechner, auf dem der Browser läuft. Die App muss dafür nicht auf diesem Rechner laufen.
Das funktioniert in **Chrome oder Edge** am Desktop, wenn die App über `http://localhost:8080` oder HTTPS geöffnet ist.
Brave hat diese Schnittstelle standardmäßig abgeschaltet (einschaltbar unter `brave://flags/#file-system-access-api`).

- Der Stick bzw. Ordner wird pro Bucket gemerkt. Beim nächsten Mal genügt „Wieder auf …“.
- Kopiert werden nur neue oder geänderte Dateien. Nach einem Abbruch geht es beim nächsten Mal dort weiter.
- Titel, die nicht mehr im Bucket sind, werden vom Stick gelöscht, aber **nur Dateien, die Crate selbst kopiert hat**.
  Darüber führt die Datei `.crate-sync.json` auf dem Stick Buch. Andere Dateien bleiben unangetastet.
- Verweigert der Browser den Zugriff auf das Stammverzeichnis des Sticks, lege dort einen Ordner an (z. B. `Musik`) und wähle diesen.
- Den Stick danach im Betriebssystem auswerfen.

## Ordnerstruktur auf dem Stick

```
Künstler/Album (Jahr)/01 - Titel.mp3
Playlists/<Name>/001 - Künstler - Titel.mp3
```

Dateinamen sind FAT32-/exFAT-tauglich. Titel, die schon im Bucket liegen, werden nicht doppelt geladen.
**Aktualisieren** bei einer Playlist lädt neue Titel nach und entfernt solche, die nicht mehr in der Playlist sind.

## Daten

Alles liegt unter `./data`: TIDAL-Session (`session.json`), Konfiguration, Manifeste und die Buckets.

Nur für die private Nutzung mit deinem eigenen TIDAL-Abo.
