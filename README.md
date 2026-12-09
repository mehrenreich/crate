# Crate – TIDAL → USB

A web app that shows your TIDAL collection (albums, playlists, artists, favorite tracks).
Whatever you select is downloaded, converted to MP3 (with ID3v2.3 tags and embedded cover art)
and written into a **bucket**: a folder with a size limit that you then copy onto a USB stick for the car.

The user interface is in German. UI labels are quoted below as they appear in the app, with a translation.

## Getting started

Requirements: Docker (with Compose) and your own TIDAL subscription.

```sh
git clone https://github.com/mehrenreich/crate && cd crate
docker compose up -d --build
```

Then open http://localhost:8080 and sign in with TIDAL (link + code).
If your user does not have UID/GID 1000, adjust `PUID`/`PGID` in `docker-compose.yml` so the files in `./data` belong to you.

## How it works

1. **Buckets → Neuer Bucket** (new bucket): set a name, a size (presets for common stick sizes) and the MP3 bitrate.
2. In the library, select albums, playlists, artists or single tracks and click **In Bucket laden** (load into bucket).
3. Follow the progress under **Downloads**. When the bucket is full, the job stops.
4. In the bucket view, click **Auf USB-Stick übertragen** (transfer to USB stick, see below), or copy the folder `./data/buckets/<name>/`, or download it as a ZIP.

## AI tips

Under **KI-Tipps** (AI tips) you describe the drive or your mood, for example “night drive, rather calm”.
Claude (`claude-opus-5-5`) puts together a selection that fits the free space in the bucket and explains each pick.
The day of the week, time of day and season are taken into account.

There are three modes: **Aus meiner Sammlung** (from my collection), **Neues entdecken** (discover new music that is not
in your collection but matches your taste) and **Mix**. Every discovery is looked up on TIDAL and only kept if it exists there;
it is then marked “Neu” (new).

With the target **„Neuer Bucket nur aus Tipps“** (new bucket from tips only), the AI plans for an empty stick of the chosen size.
One click then creates the bucket, named after the selection's title, and starts the downloads.

Setup: enter your Anthropic API key under **Einstellungen → KI-Tipps** (settings → AI tips); you get it from the Claude Console at
platform.claude.com → API Keys. The app checks the key and stores it in `data/secrets.json`, readable by the owner only.
Alternatively, set `ANTHROPIC_API_KEY` in a `.env` file; a key entered in the UI takes precedence.
The library listing is cached for an hour, which makes follow-up requests cheaper.

## Save as a TIDAL playlist

In the bucket view, **Als TIDAL-Playlist speichern** (save as TIDAL playlist) creates a playlist in your TIDAL account with all
tracks of the bucket, in the order they were added. For buckets created from AI tips (badge “✦ KI”), the playlist takes the AI's
title and introduction. Saving again updates the same playlist; if it was deleted in TIDAL, a new one is created.

## Straight onto the USB stick

The stick is plugged into the computer running the browser; the app itself does not have to run on that computer.
This works in **Chrome or Edge** on the desktop when the app is opened via `http://localhost:8080` or HTTPS.
Brave turns this API off by default (it can be enabled at `brave://flags/#file-system-access-api`).

- The stick or folder is remembered per bucket. Next time, “Wieder auf …” (again to …) is enough.
- Only new or changed files are copied. After an interruption, the next run picks up where it left off.
- Tracks that are no longer in the bucket are deleted from the stick, but **only files that Crate copied itself**.
  The file `.crate-sync.json` on the stick keeps track of them; all other files are left alone.
- If the browser refuses access to the root of the stick, create a folder there (e.g. `Music`) and choose that one.
- Eject the stick in your operating system afterwards.

## Folder layout on the stick

```
Artist/Album (Year)/01 - Title.mp3
Playlists/<Name>/001 - Artist - Title.mp3
```

File names are safe for FAT32 and exFAT. Tracks that are already in the bucket are not downloaded twice.
**Aktualisieren** (update) on a playlist downloads new tracks and removes the ones that are no longer in the playlist.

## Data

Everything lives under `./data`: the TIDAL session (`session.json`), configuration, manifests and the buckets.

For private use with your own TIDAL subscription only.
