// Release builds on Windows are "windows" programs: no black console window. See console.rs for what replaces it.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

//! Dota 2 Stream Overlay - single-exe version (Rust).
//!
//! Run:  dota-overlay              double-click: installs the Dota config, opens the setup window
//!       dota-overlay --demo       fake OpenDota; use tools/simulate.js (Node) to fake a match
//!       dota-overlay --install-gsi [dota cfg folder]
//! Flags: --port N  --host IP  --data DIR  --open  --auto-install  --no-open  --update-repo owner/name

mod console;
mod gsi;
mod installer;
mod mock;
mod opendota;
mod server;
mod updater;
mod util;

use std::future::IntoFuture;
use std::time::Duration;

/// Is another copy of THIS app already answering on the port? (Its /api/version reply looks like {"version":"x.y.z"}.)
async fn already_running(port: u16) -> bool {
    tokio::task::spawn_blocking(move || {
        ureq::get(&format!("http://127.0.0.1:{port}/api/version")).timeout(Duration::from_secs(2)).call().ok().and_then(|r| r.into_string().ok()).map_or(false, |b| b.contains("\"version\""))
    })
    .await
    .unwrap_or(false)
}

fn main_args() -> Vec<String> {
    std::env::args().skip(1).collect()
}

#[tokio::main]
async fn main() {
    console::attach_parent();
    let argv = main_args();
    let flag = |n: &str| argv.iter().any(|a| a == n);
    let opt = |n: &str| -> Option<String> {
        let i = argv.iter().position(|a| a == n)?;
        argv.get(i + 1).filter(|v| !v.starts_with("--")).cloned()
    };

    let port: u16 = opt("--port").or_else(|| std::env::var("PORT").ok()).and_then(|p| p.parse().ok()).unwrap_or(3737);
    let host = opt("--host").or_else(|| std::env::var("HOST").ok()).unwrap_or_else(|| "127.0.0.1".into()); // 127.0.0.1 = only this PC can reach it
    let demo = flag("--demo");
    let restarted = flag("--restarted");
    // Double-clicking the exe (no flags) means "do the friendly thing": install the config and open the window.
    let explicit = argv.iter().any(|a| a != "--restarted");
    let auto_install = flag("--auto-install") || !explicit;
    let open = (flag("--open") || !explicit) && !flag("--no-open") && !restarted;

    let data_dir = opt("--data")
        .or_else(|| std::env::var("DATA_DIR").ok())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.join("data"))).unwrap_or_else(|| "data".into()));
    let _ = std::fs::create_dir_all(&data_dir);
    updater::cleanup_old();

    let od_base = if demo { format!("http://127.0.0.1:{port}/mock/api") } else { "https://api.opendota.com/api".to_string() };
    let settings_file = data_dir.join(if demo { "settings.demo.json" } else { "settings.json" });
    // Updates come from exactly one GitHub repo, chosen here (forks: --update-repo you/your-fork). Never from the browser.
    let update_repo = opt("--update-repo").unwrap_or_else(|| updater::DEFAULT_REPO.to_string());
    if !updater::valid_repo(&update_repo) {
        eprintln!("--update-repo must look like owner/name");
        std::process::exit(2);
    }
    if !matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1") {
        println!("\n  WARNING: listening on {host}. Other devices on your network can reach this app.\n");
    }
    let app = server::new_app(server::Cfg { port, host: host.clone(), update_repo, demo, data_dir, settings_file, od_base });

    // --install-gsi: write the Dota config and quit
    if flag("--install-gsi") {
        let token = app.lock().settings["token"].as_str().unwrap_or("").to_string();
        let r = installer::install(port, &token, opt("--install-gsi").as_deref());
        if r["ok"] == true {
            println!("GSI config written to:\n  {}\nNow add  -gamestateintegration  to Dota 2's Steam launch options and restart Dota.", r["file"].as_str().unwrap_or(""));
        } else {
            println!("{}", r["error"].as_str().unwrap_or("failed"));
        }
        server::write_settings_now(&app);
        std::process::exit(if r["ok"] == true { 0 } else { 1 });
    }

    // Bind the port. After an update the old copy may still be shutting down, so retry for a few seconds.
    let addr = format!("{host}:{port}");
    let mut listener = None;
    for _ in 0..40 {
        match tokio::net::TcpListener::bind(&addr).await {
            Ok(l) => {
                listener = Some(l);
                break;
            }
            Err(_) if restarted => tokio::time::sleep(Duration::from_millis(250)).await,
            Err(e) => {
                // Started a second time? Then just bring up the control panel of the copy that is already running.
                if already_running(port).await {
                    if open {
                        server::open_app(&format!("http://localhost:{port}/panel"));
                    }
                    std::process::exit(0);
                }
                console::message("Dota 2 Stream Overlay", &format!("Could not start on {addr}: {e}\n\nSomething else is using this port. Close it, or start the overlay with --port 3738."));
                std::process::exit(1);
            }
        }
    }
    let Some(listener) = listener else { std::process::exit(1) };

    // Start answering requests first: in --demo mode the hero list comes from this very server.
    let serving = tokio::spawn(axum::serve(listener, server::router(app.clone())).into_future());

    server::write_settings_now(&app);

    // background jobs
    {
        let a = app.clone();
        tokio::spawn(async move {
            let mut t = tokio::time::interval(Duration::from_secs(2)); // GSI went quiet? mark disconnected
            loop {
                t.tick().await;
                server::silence_check(&a);
            }
        });
        let a = app.clone();
        tokio::spawn(async move {
            let mut t = tokio::time::interval(Duration::from_secs(600));
            t.tick().await;
            loop {
                t.tick().await;
                server::refresh_account(&a).await;
            }
        });
        let a = app.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(4)).await;
            let mut t = tokio::time::interval(Duration::from_secs(6 * 3600)); // look for a new release at start and every 6h
            loop {
                t.tick().await;
                let info = server::check_update(&a).await;
                // Install by itself, but only when you are not in a match (and the app restarts on its own).
                let idle = { let g = a.lock(); g.settings["autoUpdate"] == true && g.live["mode"] != "playing" };
                if idle && info["available"] == true {
                    let _ = server::apply_update(&a).await;
                }
            }
        });
        // The hero list and your account load in the background, so the window opens straight away.
        let a = app.clone();
        tokio::spawn(async move {
            server::load_heroes(&a).await;
            if a.lock().settings["accountId"].is_string() {
                server::refresh_account(&a).await;
            }
        });
    }

    if auto_install {
        let token = app.lock().settings["token"].as_str().unwrap_or("").to_string();
        let r = installer::install(port, &token, None);
        match r["file"].as_str() {
            Some(f) if r["ok"] == true => println!("  GSI config installed: {f}"),
            _ => println!("  (Dota folder not found yet - the setup wizard will help)"),
        }
    }
    if open {
        let done = app.lock().settings["setupDone"] == true;
        server::open_app(&format!("http://localhost:{port}/{}", if done { "panel" } else { "setup" }));
    }

    println!("\n  Dota 2 Stream Overlay v{} {}\n", updater::current_version(), if demo { "(DEMO MODE)" } else { "" });
    println!("  Control panel : http://localhost:{port}/panel");
    println!("  Landscape     : http://localhost:{port}/overlay/landscape   (OBS size 1920x1080)");
    println!("  Portrait      : http://localhost:{port}/overlay/portrait    (OBS size 1080x1920)\n");
    println!("  Running in the background. Stop it with the Quit button in the control panel.\n");

    if let Ok(Err(e)) = serving.await {
        eprintln!("server stopped: {e}");
    }
}
