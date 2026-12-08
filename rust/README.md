# Dota 2 Stream Overlay - Rust version

Same app as the Node version, but the server is a single small `.exe` (about 3 MB, no Node.js needed).
The overlay pages (`../public`) are the same files: they are baked into the exe when you build it.

## Use it
Download `dota-overlay-windows-x64.exe` from the Releases page, put it in its own folder, double-click it.
It installs the Dota config, opens the setup window, and keeps its console open while you stream.
Settings are saved in a `data` folder next to the exe. Updates: panel > Updates > Update now.

Flags (only needed for testing): `--demo` fake OpenDota, `--port 3738`, `--data DIR`, `--no-open`, `--install-gsi [dir]`.

## Build it
```
cd rust
cargo run -- --demo --no-open        # dev run (reads ../public from disk, so edits show on refresh)
cargo test                           # unit tests
cargo build --release                # the real exe: rust/target/release/dota-overlay(.exe)
```
Install Rust from https://rustup.rs (on Windows it also asks for the "C++ build tools").
To try it with a fake match: `cargo run -- --demo`, then `node ../tools/simulate.js` in another terminal.

## Release a new version
1. Bump `version` in `rust/Cargo.toml`.
2. `git tag v2.2.0 && git push --tags`
3. GitHub Actions builds the Windows + Linux exe, writes `.sha256` checksum files, and publishes a Release.
Running copies see it within 6 hours (or when you press "Check for updates"), verify the checksum, swap the exe and restart.

## Read the code in this order
| File | What it does | Rust ideas you meet |
|---|---|---|
| `src/util.rs` | JS-style helpers (`truthy`, `deep_merge`) | `match`, references, `serde_json::Value` |
| `src/gsi.rs` | Dota JSON -> clean state, event detection (`Tracker`) | `struct` + `impl`, `Option`, `HashSet`, tests |
| `src/opendota.rs` | rank / W-L / recent matches from OpenDota | `async`, `Result` and `?`, `tokio::join!` |
| `src/installer.rs` | finds Dota, writes the GSI config | `cfg!(windows)`, `PathBuf`, spawning programs |
| `src/updater.rs` | GitHub Release self-update with SHA-256 check | hashing, files, `OnceLock`, restarting yourself |
| `src/server.rs` | every route, live state, Server-Sent Events | `Arc<Mutex<..>>`, axum handlers, broadcast channel |
| `src/main.rs` | flags, startup, background jobs | `#[tokio::main]`, `tokio::spawn` |

The one rule worth remembering (`server.rs`): lock the shared state, change it, unlock, and never `.await` while holding the lock.

## How it was checked
- 10 unit tests (`cargo test`).
- A scripted 112-step match was sent to both the Node and Rust servers: the live state, session totals and all 9 alerts were identical.
- 28 API calls (settings, MMR, connect, layout reset...) gave identical answers on both.
- The self-updater was run against a fake release server: bad checksum refused, good one swapped the exe and restarted.
- Not run here: a Windows build (CI does that on `windows-latest`), and anything against a real Dota 2 client.
