# Dota 2 Stream Overlay (landscape + portrait)

Works in **OBS** and **TikTok LIVE Studio**. No npm install, no dependencies: just Node.js 18+.

## Rust version (single .exe)
The branch `rust-port` has the same server written in Rust: one ~3 MB exe, no Node.js. See `rust/README.md`. This Node version keeps working.

## Quick start (Windows)
Download this repo (green **Code** button > **Download ZIP**) and unzip it, then:
1. Put the folder anywhere (e.g. `Documents\DotaOverlay`).
2. Double-click **`start.bat`**. First time only, it installs Node.js for you (Windows Package Manager), writes the Dota config, and opens the **setup guide** in an app-style window.
3. Follow the 7 steps: pick TikTok / OBS, connect Dota, connect your account, choose screen size, place your game capture, copy the overlay link into OBS or TikTok LIVE Studio.
4. Keep the black `start.bat` window open while you stream. Next time you just double-click `start.bat` again; the control panel opens directly.

Linux / macOS: `./start.sh`. Try it without playing: `node server.js --demo`, then `node tools/simulate.js` in another terminal.

## Screen setup (portrait friendly)
Panel > **Screen setup** (or wizard step 5). Choose your output size (1080x1920, 720x1280, 1920x1080 ...) and drag the blue dashed **game capture box** in the preview. Presets: Fit width, 2x zoom, Tall, Full screen, Minimap close-up. Widgets re-arrange around the box automatically. The panel prints the **exact OBS numbers** (crop, size, position). Drag any widget yourself and auto-arrange turns off (tick the box to go back).
Maths (`public/shared.js`, `obsInfo`): the game is scaled to fill the box, zoom shrinks the visible part of the source (visible = source / zoom), and the crop is how much source is left outside that window around the "look at" point.

## Updating (you and your users)
The app can update itself from any place that serves static files (a GitHub repo raw URL, GitHub Pages, your own server).
1. This repo is the update host: `app.config.json` already points at its raw URL, so every copy checks here. (Forking? Change `updateUrl` in `app.config.json`, or start with `--update-url <address>`. It cannot be changed from the panel on purpose.)
2. When you change something: bump `"version"` in `package.json`, run `node tools/make-release.js "what changed"`, and upload the files plus the generated `manifest.json`.
3. Commit and push `manifest.json` together with the changed files. Everyone's panel shows **"New version ready"** (checked at start and every 6 hours). One click downloads, verifies SHA-256 for every file, swaps them in and restarts.
Safety: files are only replaced if every checksum matches; only `lib/`, `public/`, `tools/`, `server.js`, `package.json`, `README.md` can be replaced; `data/` (settings) and `app.config.json` are never touched. The address must be `https://`. The update host is trusted, so only point it at a place you control.

## How it works (the part you can explain to others)
```
Dota 2 --POST JSON every ~1s--> server.js --Server-Sent Events--> overlay.html (OBS / TikTok)
                                   |  ^
                  OpenDota API <---+  +--- panel.html (settings, drag layout)
```
- `lib/gsi.js`: normalizes Dota's JSON and detects events by comparing the new state to the previous one (kills went 4 -> 5 = a kill; 3 kills within 18s = triple kill).
- `lib/opendota.js`: rank, W/L, recent matches, top heroes by account ID.
- `server.js`: tiny HTTP server, settings in `data/settings.json`, pushes snapshots to every overlay.
- `lib/updater.js`: manifest + checksum updater. `public/setup.js`: wizard. `public/screen-ui.js` + `arrange()` in `shared.js`: the screen planner.
- `public/overlay.js`: draws widgets from a snapshot. `public/shared.js`: the widget registry (add a widget there + a render function in overlay.js).

## Features
Profile + rank medal, session W/L + streak + MMR change, last-20 form with hero icons, top heroes (30 days), score/clock/day-night/pause, Roshan respawn window, Aegis timer, bounty/power/wisdom rune timers, hero card (HP/mana, respawn, buyback, Aghs/Shard, stun/silence), KDA + LH/DN + GPM/XPM + net worth + damage, items with cooldowns/neutral/backpack, ability cooldowns, multi-kill/streak/death/Roshan/win/loss alerts, post-game card, minimap blocker, hero-pick blocker, drag-and-drop layout editor with TikTok safe-zone guides, webhook alerts (`POST /api/alert {"title","sub"}`).

## TikTok LIVE Studio notes
- Add the overlay as a **Link** source. If it appears tiny or vanishes during battles/co-hosting, put the overlay in OBS and send OBS **Virtual Camera** to TikTok LIVE Studio as a Camera source.
- Portrait: keep widgets inside the red safe-zone guides (top ~154px, bottom ~420px, right ~170px are covered by TikTok UI).

## Known limits (honest list)
- Dota never shares MMR, so you enter it once (optionally auto +/-25 per match).
- The blockers are solid boxes (a browser source cannot blur your game capture). Position them over your minimap in the editor. GSI cannot see the queue, so there is no queue blocker.
- Rune timings and Roshan windows are constants in `lib/gsi.js` (`CFG`): check them against the current patch.
- Roshan/Aegis use Dota's `events`/`roshan_state` fields. If a timer looks off, open the panel's "Debug" section to see the raw payload.
- Hero/item art loads from Valve's CDN; if offline it falls back to text tiles.
- Match history needs "Expose Public Match Data" enabled in Dota.


## Notes
Unofficial fan tool. Not affiliated with or endorsed by Valve. Dota 2 and Steam are trademarks of Valve Corporation. Hero, item and ability images are loaded from Valve's public CDN and are not included in this repo; the rank medals are original drawings.

License: MIT (see `LICENSE`).

## Security

This app runs a small web server on your own PC, so it is built to resist attacks from websites you visit while it is running:

- **Only this app can talk to it.** Every request must carry the right `Host` and (if a browser sent it) the right `Origin`. Other websites and DNS-rebinding tricks get `403`.
- **Dota must prove itself.** The setup writes a random 128-bit token into the Dota config file. Game data without that token is rejected, and the token is never shown in any API.
- **The update source cannot be changed from the browser.** It is set only in `app.config.json` (or `--update-url`), must be `https`, and every downloaded file is checked against a SHA-256 from the manifest before it replaces anything.
- **No arbitrary file writes.** The Dota config is only ever written to the auto-detected Steam folder.
- **Strict page rules.** A Content-Security-Policy blocks inline scripts, and every setting is validated before it is saved; bad values get `400` instead of being stored.
- **Safe defaults.** It listens on `127.0.0.1` only, and your settings file is readable only by you.

Found a problem? Open an issue on GitHub.

The Rust version has the same protections; see `rust/README.md` for how each one works.
