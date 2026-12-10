<p align="center"><img src="assets/icon.png" width="128" alt="Dota 2 Stream Overlay icon"></p>

# Dota 2 Stream Overlay (landscape + portrait)

A Dota 2 overlay for streamers. Works in **OBS** and **TikTok LIVE Studio**. One small `.exe`, nothing to install.

## Quick start (Windows)
1. Go to the [**Releases**](../../releases/latest) page and download `dota-overlay-windows-x64.exe`.
2. Put it in its own folder (e.g. `Documents\DotaOverlay`) and double-click it. First time only, it writes the Dota config and opens the **setup guide** in an app-style window.
3. Follow the 7 steps: pick TikTok / OBS, connect Dota, connect your account, choose screen size, place your game capture, copy the overlay link into OBS or TikTok LIVE Studio.
4. There is no black window. **Closing the control panel closes the whole overlay** (turn that off in the panel under Closing and updates if you want it to keep running with the panel closed). Next time just double-click the exe again. New versions install by themselves when you are not in a match, and the app restarts on its own.

Windows may show a "SmartScreen" warning because the exe is new and unsigned: click **More info > Run anyway**. You can read every line of the code in this repo, and CI builds the exe from it.

Linux / macOS: download the matching file from Releases, or build it yourself (see `rust/README.md`).
Try it without playing: run the exe with `--demo`, then `node tools/simulate.js` in another terminal.

## Screen setup (portrait friendly)
Panel > **Screen setup** (or wizard step 5). Choose your output size (1080x1920, 720x1280, 1920x1080 ...) and drag the blue dashed **game capture box** in the preview. Presets: Fit width, 2x zoom, Tall, Full screen, Minimap close-up. Widgets re-arrange around the box automatically. The panel prints the **exact OBS numbers** (crop, size, position). Drag any widget yourself and auto-arrange turns off (tick the box to go back). Maths (`public/shared.js`, `obsInfo`): the game is scaled to fill the box, zoom shrinks the visible part of the source (visible = source / zoom), and the crop is how much source is left out on each side.

## Updating
The app checks this repo's latest **Release** at start and every 6 hours. When there is a new version the panel shows **"New version ready"**. One click downloads it, checks its SHA-256, swaps the exe and restarts.
Releasing a new version (you): bump `version` in `rust/Cargo.toml`, then `git tag v2.2.0 && git push --tags`. GitHub Actions builds the Windows + Linux exe, writes the `.sha256` files and publishes the Release.
Forking? Start the app with `--update-repo you/your-fork`. The update source cannot be changed from the panel on purpose, so no website can redirect your updates.

## How it works (the part you can explain to others)
```
Dota 2 --POST JSON every ~1s--> server --Server-Sent Events--> overlay.html (OBS / TikTok)
                                   |  ^
                  OpenDota API <---+  +--- panel.html (settings, drag layout)
```
- `rust/src/gsi.rs`: normalizes Dota's JSON and detects events by comparing the new state to the previous one (kills went 4 -> 5 = a kill; 3 kills within 18s = triple kill).
- `rust/src/opendota.rs`: rank, W/L, recent matches, top heroes by account ID.
- `rust/src/server.rs`: tiny HTTP server, settings in `data/settings.json`, pushes snapshots to every overlay.
- `rust/src/updater.rs`: Releases updater. `public/setup.js`: wizard. `public/screen-ui.js` + `arrange()` in `shared.js`: the screen planner.
- `public/overlay.js`: draws widgets from a snapshot. `public/shared.js`: the widget registry (add a widget there + a render function in overlay.js). The `public/` pages are baked into the exe at build time.
- `rust/README.md` has a reading order for the code and notes on the Rust ideas used.

## Features
Profile + rank medal, session W/L + streak + MMR change, last-20 form with hero icons, top heroes (30 days), score/clock/day-night/pause, Roshan respawn window, Aegis timer, bounty/power/wisdom rune timers, hero card (HP/mana, respawn, buyback, Aghs/Shard, stun/silence), KDA + LH/DN + GPM/XPM + net worth + damage, items with cooldowns/neutral/backpack, ability cooldowns, multi-kill/streak/death/Roshan/win/loss alerts, post-game card, minimap blocker, hero-pick blocker, drag-and-drop layout editor with TikTok safe-zone guides, webhook alerts (`POST /api/alert {"title","sub"}`).

## TikTok LIVE Studio notes
- Newer TikTok LIVE Studio versions only accept **https** links in the Link box, so they reject this local overlay link ("Enter correct URL"), with `localhost` and with `127.0.0.1`. Use the **OBS Virtual Camera** route: add the overlay in OBS as a Browser source, press **Start Virtual Camera**, and add **OBS Virtual Camera** as a Camera source in TikTok LIVE Studio. (Older versions may still take the Link directly.)
- Portrait: keep widgets inside the red safe-zone guides (top ~154px, bottom ~420px, right ~170px are covered by TikTok UI).

## Security
This app runs a small web server on your own PC, so it is built to resist attacks from websites you visit while it is running:

- **Only this app can talk to it.** Every request must carry the right `Host` and (if a browser sent it) the right `Origin`. Other websites and DNS-rebinding tricks get `403`.
- **Dota must prove itself.** Setup writes a random 128-bit token into the Dota config file. Game data without that token is rejected, and the token is never shown in any API.
- **The update source is fixed.** Only the repo set at start-up, over https, from its own release files, and the download must match its SHA-256 before the exe is swapped.
- **No arbitrary file writes.** The Dota config is only ever written to the auto-detected Steam folder.
- **Strict page rules.** A Content-Security-Policy blocks inline scripts, and every setting is validated before it is saved; bad values get `400` instead of being stored.
- **Safe defaults.** It listens on `127.0.0.1` only, and your settings file is readable only by you (Linux/macOS).

`rust/README.md` shows where each one lives in the code. Found a problem? Open an issue on GitHub.

## Known limits (honest list)
- Dota never shares MMR, so you enter it once (optionally auto +/-25 per match).
- The blockers are solid boxes (a browser source cannot blur your game capture). Position them over your minimap in the editor. GSI cannot see the queue, so there is no queue blocker.
- Rune timings and Roshan windows are constants in `rust/src/gsi.rs` (and `lib/gsi.js`), checked against patch 7.42: Roshan respawns 8:00-11:00 after the first kill, 1:00 sooner per kill, never under 5:00. Check them after each new patch.
- Roshan/Aegis use Dota's `events`/`roshan_state` fields. If a timer looks off, open the panel's "Debug" section to see the raw payload.
- Hero/item art loads from Valve's CDN; if offline it falls back to text tiles.
- Match history needs "Expose Public Match Data" enabled in Dota.
- The Windows exe is built by GitHub Actions; if something breaks on your PC, open an issue and describe what you see (start the exe from a terminal to see its log).

## Node.js version (alternative)
The original version of this app is still here and kept working: `server.js`, `lib/`, `start.bat`, `start.sh`. It needs Node.js 18+ (`start.bat` installs it for you) and updates itself from `manifest.json` in this repo. Use it if you want to edit the server without a Rust toolchain: `node server.js --demo`.

## Notes
Unofficial fan tool. Not affiliated with or endorsed by Valve. Dota 2 and Steam are trademarks of Valve Corporation. Hero, item and ability images are loaded from Valve's public CDN and are not included in this repo; the rank medals are original drawings.

License: MIT (see `LICENSE`).
