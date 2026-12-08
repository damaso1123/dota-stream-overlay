//! server.rs - the brain: HTTP routes, live state, settings, Server-Sent Events.
//!
//!   Dota 2 --POST /gsi--> [ this server ] --SSE /events--> overlay pages (OBS / TikTok LIVE Studio)
//!                              |  ^
//!                              |  +-- control panel (/panel) changes settings via /api/*
//!                              +----- OpenDota API (account, rank, recent matches)
//!
//! All shared data lives in one `Inner` struct behind a Mutex. Rule used everywhere: lock, change, unlock,
//! and never `.await` while holding the lock (that is what keeps the server from freezing).

use crate::gsi::{normalize, Tracker};
use crate::util::{deep_merge, js_string, now_ms, truthy};
use crate::{installer, mock, opendota, updater};
use axum::body::Bytes;
use axum::extract::{Path as UrlPath, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::http::{Method, StatusCode, Uri};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use futures_util::{Stream, StreamExt};
use rust_embed::RustEmbed;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;
use tokio_stream::wrappers::BroadcastStream;

/// The overlay/panel web pages (../public) are baked into the exe at build time.
#[derive(RustEmbed)]
#[folder = "../public/"]
struct Assets;

pub struct Cfg {
    pub port: u16,
    pub demo: bool,
    pub data_dir: PathBuf,
    pub settings_file: PathBuf,
    pub od_base: String, // OpenDota base URL (the built-in mock in demo mode)
}

/// A message pushed to every connected overlay.
#[derive(Clone)]
pub enum Msg {
    Snapshot(String),
    Alert(String),
}

pub struct Inner {
    pub settings: Value,
    pub live: Value,
    pub last_gsi_at: u64,
    pub last_raw: Value,
    pub account: Value,
    pub account_error: Option<String>,
    pub heroes: Value,
    pub last_match: Value,
    pub update_info: Value,
    pub tracker: Tracker,
    warned_no_token: bool,
    bc_pending: bool,
    save_pending: bool,
}

pub struct App {
    pub cfg: Cfg,
    pub inner: Mutex<Inner>,
    pub tx: broadcast::Sender<Msg>,
}
pub type Shared = Arc<App>;

fn disconnected() -> Value {
    json!({ "connected": false, "mode": "idle", "phase": "none" })
}

// ---------- settings (saved to data/settings.json) ----------
fn default_settings() -> Value {
    use rand::Rng;
    let token: String = (0..8).map(|_| format!("{:02x}", rand::thread_rng().gen::<u8>())).collect();
    json!({
        "accountId": null,
        "token": token,
        "opendotaKey": "",
        "calibrate": false,
        "theme": { "accent": "#d4a84b", "accent2": "#66c0f4", "opacity": 0.9 },
        "mmr": { "current": null, "perMatch": 25, "auto": false },
        "session": { "wins": 0, "losses": 0, "startedAt": now_ms(), "startMmr": null, "results": [], "lastCounted": null },
        "setupDone": false,
        "platform": "both", // tiktok | obs | both (chosen in the setup wizard)
        "updateUrl": "",
        "screen": { "src": { "w": 1920, "h": 1080 }, "landscape": {}, "portrait": {} }, // output size, game-capture box, auto-arrange
        "widgets": { "landscape": {}, "portrait": {} }, // overrides of {on, mode} per widget (defaults live in public/shared.js)
        "layout": { "landscape": {}, "portrait": {} },  // overrides of {x, y, s} per widget
    })
}

pub fn load_settings(file: &std::path::Path) -> Value {
    let mut s = default_settings();
    if let Ok(text) = std::fs::read_to_string(file) {
        if let Ok(saved) = serde_json::from_str::<Value>(&text) {
            deep_merge(&mut s, &saved);
        }
    }
    // v1 shipped orange/teal as the default look; move anyone still on those to the Dota-style colours
    if s["theme"]["accent"] == "#ff5a3c" && s["theme"]["accent2"] == "#37d6c4" {
        s["theme"] = json!({ "accent": "#d4a84b", "accent2": "#66c0f4", "opacity": 0.9 });
    }
    s
}

pub fn new_app(cfg: Cfg) -> Shared {
    let settings = load_settings(&cfg.settings_file);
    let (tx, _) = broadcast::channel(64);
    Arc::new(App {
        cfg,
        tx,
        inner: Mutex::new(Inner {
            settings,
            live: disconnected(),
            last_gsi_at: 0,
            last_raw: Value::Null,
            account: Value::Null,
            account_error: None,
            heroes: json!({}),
            last_match: Value::Null,
            update_info: Value::Null,
            tracker: Tracker::new(),
            warned_no_token: false,
            bc_pending: false,
            save_pending: false,
        }),
    })
}

/// Write settings to disk a moment later (batches bursts of changes into one write).
pub fn save_settings(app: &Shared) {
    {
        let mut g = app.inner.lock().unwrap();
        if g.save_pending {
            return;
        }
        g.save_pending = true;
    }
    let app = app.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(400)).await;
        write_settings_now(&app);
    });
}

pub fn write_settings_now(app: &Shared) {
    let text = {
        let mut g = app.inner.lock().unwrap();
        g.save_pending = false;
        serde_json::to_string_pretty(&g.settings).unwrap_or_default()
    };
    let _ = std::fs::write(&app.cfg.settings_file, text);
}

// ---------- snapshot + Server-Sent Events ----------
fn snapshot(g: &Inner) -> Value {
    let s = &g.settings["session"];
    let results: Vec<Value> = s["results"].as_array().cloned().unwrap_or_default();
    // current streak = how many of the same result at the end of the list
    let mut streak = json!({ "type": "", "n": 0 });
    for r in results.iter().rev() {
        if streak["type"] == "" {
            streak = json!({ "type": r, "n": 1 });
        } else if *r == streak["type"] {
            streak["n"] = json!(streak["n"].as_i64().unwrap_or(0) + 1);
        } else {
            break;
        }
    }
    let m = &g.settings["mmr"];
    let delta = match (m["current"].as_f64(), s["startMmr"].as_f64()) {
        (Some(c), Some(st)) => json!((c - st) as i64),
        _ => Value::Null,
    };
    let last10: Vec<Value> = results.iter().rev().take(10).rev().cloned().collect();
    json!({
        "now": now_ms(),
        "live": g.live,
        "account": g.account,
        "accountError": g.account_error,
        "lastMatch": g.last_match,
        "session": { "wins": s["wins"], "losses": s["losses"], "startedAt": s["startedAt"], "results": last10, "streak": streak, "mmrDelta": delta },
        "mmr": m["current"],
        "settings": {
            "theme": g.settings["theme"], "widgets": g.settings["widgets"], "layout": g.settings["layout"],
            "calibrate": g.settings["calibrate"], "screen": g.settings["screen"],
        },
    })
}

/// Tell every overlay to redraw. Bursts are merged: at most ~7 pushes per second.
pub fn broadcast(app: &Shared) {
    {
        let mut g = app.inner.lock().unwrap();
        if g.bc_pending {
            return;
        }
        g.bc_pending = true;
    }
    let app = app.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(140)).await;
        let msg = {
            let mut g = app.inner.lock().unwrap();
            g.bc_pending = false;
            snapshot(&g).to_string()
        };
        let _ = app.tx.send(Msg::Snapshot(msg)); // Err just means nobody is listening
    });
}

fn push_alert(app: &Shared, a: &Value) {
    let _ = app.tx.send(Msg::Alert(a.to_string()));
}

// ---------- account (OpenDota) ----------
pub async fn connect_account(app: &Shared, id: &str) -> Result<(), String> {
    let acc = opendota::parse_account_id(id).ok_or("That does not look like a Dota account ID.")?;
    app.inner.lock().unwrap().settings["accountId"] = json!(acc);
    save_settings(app);
    refresh_account(app).await;
    Ok(())
}

pub async fn refresh_account(app: &Shared) {
    let (acc_id, key, need_heroes) = {
        let g = app.inner.lock().unwrap();
        (
            g.settings["accountId"].as_str().map(String::from),
            g.settings["opendotaKey"].as_str().unwrap_or("").to_string(),
            g.heroes.as_object().map(|o| o.is_empty()).unwrap_or(true),
        )
    };
    let Some(acc_id) = acc_id else { return };
    let base = &app.cfg.od_base;
    match opendota::fetch_account(base, &acc_id, &key).await {
        Ok(a) => {
            {
                let mut g = app.inner.lock().unwrap();
                g.account = a;
                g.account_error = None;
            }
            if need_heroes {
                load_heroes(app).await;
            }
        }
        Err(e) => app.inner.lock().unwrap().account_error = Some(e),
    }
    broadcast(app);
}

pub async fn load_heroes(app: &Shared) {
    let key = app.inner.lock().unwrap().settings["opendotaKey"].as_str().unwrap_or("").to_string();
    let name = if app.cfg.demo { "heroes.demo.json" } else { "heroes.json" };
    let h = opendota::load_heroes(&app.cfg.od_base, &app.cfg.data_dir, &key, name).await;
    app.inner.lock().unwrap().heroes = h;
}

// ---------- GSI ----------
/// Everything that happens when Dota POSTs a payload. Returns what to do after the lock is released.
struct GsiOutcome {
    alerts: Vec<Value>,
    match_ended: bool,
    auto_connect: Option<String>,
}

fn handle_gsi(app: &Shared, raw: Value) -> GsiOutcome {
    let mut g = app.inner.lock().unwrap();
    g.last_raw = raw.clone();
    g.last_gsi_at = now_ms();
    let mut out = GsiOutcome { alerts: vec![], match_ended: false, auto_connect: None };

    // Optional token check. If Dota sends a token and it is wrong, drop the payload.
    let tok = &raw["auth"]["token"];
    if truthy(tok) && tok.as_str() != g.settings["token"].as_str() {
        return out;
    }
    if !truthy(tok) && !g.warned_no_token {
        g.warned_no_token = true;
        println!("[gsi] payload had no auth token (fine, the server only listens on this PC).");
    }

    let last_counted = g.settings["session"]["lastCounted"].as_str().map(String::from);
    let res = g.tracker.update(normalize(&raw), last_counted.as_deref());
    g.live = res.live;

    // Auto-connect: Dota tells us which account is playing.
    if !truthy(&g.settings["accountId"]) && truthy(&g.live["player"]["accountId"]) {
        out.auto_connect = Some(js_string(&g.live["player"]["accountId"]));
    }
    if let Some((won, id)) = res.match_end {
        on_match_end(&mut g, won, &id);
        out.match_ended = true;
    }
    out.alerts = res.alerts;
    out
}

fn on_match_end(g: &mut Inner, won: bool, match_id: &str) {
    let live = g.live.clone();
    {
        let s = &mut g.settings["session"];
        s["lastCounted"] = json!(match_id);
        let key = if won { "wins" } else { "losses" };
        s[key] = json!(s[key].as_i64().unwrap_or(0) + 1);
        if let Some(r) = s["results"].as_array_mut() {
            r.push(json!(if won { "W" } else { "L" }));
            if r.len() > 40 {
                r.remove(0);
            }
        }
    }
    if g.settings["mmr"]["auto"] == true && g.settings["mmr"]["current"].is_number() {
        let step = g.settings["mmr"]["perMatch"].as_i64().unwrap_or(25);
        let cur = g.settings["mmr"]["current"].as_i64().unwrap_or(0);
        g.settings["mmr"]["current"] = json!(cur + if won { step } else { -step });
    }
    let (p, h) = (&live["player"], &live["hero"]);
    let hero_name = g.heroes[js_string(&h["id"]).as_str()]["name"].clone();
    g.last_match = json!({
        "matchId": match_id, "won": won, "endedAt": now_ms(), "duration": live["clock"].as_f64().unwrap_or(0.0).max(0.0) as i64,
        "hero": { "short": h["short"], "name": if hero_name.is_null() { json!("") } else { hero_name } },
        "k": p["kills"], "d": p["deaths"], "a": p["assists"], "lh": p["lh"], "dn": p["dn"], "gpm": p["gpm"], "xpm": p["xpm"],
        "netWorth": p["netWorth"], "heroDamage": p["heroDamage"], "towerDamage": p["towerDamage"],
    });
}

async fn gsi_route(State(app): State<Shared>, body: Bytes) -> StatusCode {
    let raw: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => return StatusCode::BAD_REQUEST,
        }
    };
    let out = handle_gsi(&app, raw);
    if let Some(id) = out.auto_connect {
        let a = app.clone();
        tokio::spawn(async move {
            let _ = connect_account(&a, &id).await;
        });
    }
    if out.match_ended {
        save_settings(&app);
        // OpenDota needs a little time to see the new match
        for secs in [45u64, 4 * 60] {
            let a = app.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(secs)).await;
                refresh_account(&a).await;
            });
        }
    }
    for a in &out.alerts {
        push_alert(&app, a);
    }
    broadcast(&app);
    StatusCode::OK
}

/// GSI went quiet (Dota closed / back in the menu): mark disconnected. Called every 2s from main.
pub fn silence_check(app: &Shared) {
    let changed = {
        let mut g = app.inner.lock().unwrap();
        if g.live["connected"] == true && now_ms().saturating_sub(g.last_gsi_at) > 15_000 {
            g.live = disconnected();
            true
        } else {
            false
        }
    };
    if changed {
        broadcast(app);
    }
}

// ---------- small response helpers ----------
fn json_resp(code: StatusCode, v: Value) -> Response {
    (code, [(CONTENT_TYPE, "application/json"), (CACHE_CONTROL, "no-store")], v.to_string()).into_response()
}
fn ok() -> Response {
    json_resp(StatusCode::OK, json!({ "ok": true }))
}
/// Lenient body parsing: empty or broken JSON just means "no fields".
fn body_json(b: &Bytes) -> Value {
    serde_json::from_slice(b).unwrap_or_else(|_| json!({}))
}

// ---------- routes ----------
async fn events(State(app): State<Shared>) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = app.tx.subscribe();
    let first = snapshot(&app.inner.lock().unwrap()).to_string(); // new overlays get the current state right away
    let updates = BroadcastStream::new(rx).filter_map(|m| async move {
        match m {
            Ok(Msg::Snapshot(s)) => Some(Ok(Event::default().data(s))),
            Ok(Msg::Alert(s)) => Some(Ok(Event::default().event("alert").data(s))),
            Err(_) => None, // this client lagged behind; the next snapshot catches it up
        }
    });
    let stream = futures_util::stream::once(async move { Ok(Event::default().data(first)) }).chain(updates);
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)).text("ping"))
}

async fn api_state(State(app): State<Shared>) -> Response {
    json_resp(StatusCode::OK, snapshot(&app.inner.lock().unwrap()))
}
async fn api_heroes(State(app): State<Shared>) -> Response {
    json_resp(StatusCode::OK, app.inner.lock().unwrap().heroes.clone())
}
async fn api_raw(State(app): State<Shared>) -> Response {
    let g = app.inner.lock().unwrap();
    json_resp(StatusCode::OK, if g.last_raw.is_null() { json!({}) } else { g.last_raw.clone() })
}
async fn api_version() -> Response {
    json_resp(StatusCode::OK, json!({ "version": updater::current_version() }))
}
async fn api_status(State(app): State<Shared>) -> Response {
    let g = app.inner.lock().unwrap();
    let s = &g.settings;
    let player_id = &g.live["player"]["accountId"];
    json_resp(StatusCode::OK, json!({
        "demo": app.cfg.demo, "port": app.cfg.port, "gsiConnected": g.live["connected"],
        "lastGsiAgo": if g.last_gsi_at > 0 { json!(now_ms().saturating_sub(g.last_gsi_at)) } else { Value::Null },
        "gsiAccountId": if truthy(player_id) { player_id.clone() } else { Value::Null },
        "accountId": s["accountId"], "accountError": g.account_error,
        "mode": g.live["mode"], "phase": g.live["phase"], "calibrate": s["calibrate"], "mmr": s["mmr"], "theme": s["theme"],
        "opendotaKey": truthy(&s["opendotaKey"]), "widgets": s["widgets"], "screen": s["screen"],
        "setupDone": s["setupDone"], "platform": s["platform"],
        "version": updater::current_version(), "updateUrl": updater::repo_from(s["updateUrl"].as_str().unwrap_or("")),
        "update": g.update_info,
    }))
}
async fn api_cfg(State(app): State<Shared>) -> Response {
    let token = app.inner.lock().unwrap().settings["token"].as_str().unwrap_or("").to_string();
    (
        StatusCode::OK,
        [(CONTENT_TYPE, "text/plain".to_string()), (CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", installer::FILE_NAME))],
        installer::cfg_text(app.cfg.port, &token),
    )
        .into_response()
}
async fn api_connect(State(app): State<Shared>, body: Bytes) -> Response {
    let b = body_json(&body);
    match connect_account(&app, &js_string(&b["id"])).await {
        Ok(()) => {
            let g = app.inner.lock().unwrap();
            json_resp(StatusCode::OK, json!({ "ok": g.account_error.is_none(), "error": g.account_error, "account": g.account }))
        }
        Err(e) => json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": e })),
    }
}
async fn api_open(State(app): State<Shared>) -> Response {
    open_app(&format!("http://localhost:{}/panel", app.cfg.port));
    ok()
}
async fn api_disconnect(State(app): State<Shared>) -> Response {
    {
        let mut g = app.inner.lock().unwrap();
        g.settings["accountId"] = Value::Null;
        g.account = Value::Null;
    }
    save_settings(&app);
    broadcast(&app);
    ok()
}
async fn api_refresh(State(app): State<Shared>) -> Response {
    refresh_account(&app).await;
    let err = app.inner.lock().unwrap().account_error.clone();
    json_resp(StatusCode::OK, json!({ "ok": err.is_none(), "error": err }))
}
async fn api_settings(State(app): State<Shared>, body: Bytes) -> Response {
    let b = body_json(&body);
    {
        let mut g = app.inner.lock().unwrap();
        // partial update; only these keys are allowed
        for k in ["theme", "widgets", "layout", "mmr", "calibrate", "opendotaKey", "screen", "setupDone", "platform", "updateUrl"] {
            if let Some(v) = b.get(k) {
                if v.is_object() {
                    deep_merge(&mut g.settings[k], v);
                } else {
                    g.settings[k] = v.clone();
                }
            }
        }
    }
    save_settings(&app);
    broadcast(&app);
    ok()
}
async fn api_layout_reset(State(app): State<Shared>, body: Bytes) -> Response {
    let b = body_json(&body);
    if let Some(l @ ("landscape" | "portrait")) = b["layout"].as_str() {
        let mut g = app.inner.lock().unwrap();
        g.settings["layout"][l] = json!({});
        g.settings["widgets"][l] = json!({});
        if !g.settings["screen"][l].is_object() {
            g.settings["screen"][l] = json!({});
        }
        g.settings["screen"][l]["auto"] = json!(true);
    }
    save_settings(&app);
    broadcast(&app);
    ok()
}
async fn api_session_reset(State(app): State<Shared>) -> Response {
    {
        let mut g = app.inner.lock().unwrap();
        let mmr = g.settings["mmr"]["current"].clone();
        let s = &mut g.settings["session"];
        *s = json!({ "wins": 0, "losses": 0, "results": [], "startedAt": now_ms(), "startMmr": mmr, "lastCounted": s["lastCounted"] });
    }
    save_settings(&app);
    broadcast(&app);
    ok()
}
async fn api_mmr(State(app): State<Shared>, body: Bytes) -> Response {
    let b = body_json(&body);
    {
        let mut g = app.inner.lock().unwrap();
        if b["set"].is_number() {
            g.settings["mmr"]["current"] = b["set"].clone();
            if g.settings["session"]["startMmr"].is_null() {
                g.settings["session"]["startMmr"] = b["set"].clone();
            }
        }
        if let (Some(d), Some(c)) = (b["delta"].as_f64(), g.settings["mmr"]["current"].as_f64()) {
            g.settings["mmr"]["current"] = json!((c + d) as i64);
        }
    }
    save_settings(&app);
    broadcast(&app);
    ok()
}
/// Webhook: anything (Stream Deck, TikFinity, Streamer.bot...) can pop an alert on stream.
async fn api_alert(State(app): State<Shared>, body: Bytes) -> Response {
    let b = body_json(&body);
    let cut = |v: &Value, d: &str, n: usize| -> String { if truthy(v) { js_string(v) } else { d.to_string() }.chars().take(n).collect() };
    let kind = if truthy(&b["kind"]) { js_string(&b["kind"]) } else { "custom".to_string() };
    push_alert(&app, &json!({ "kind": kind, "title": cut(&b["title"], "ALERT", 40), "sub": cut(&b["sub"], "", 80) }));
    ok()
}
fn repo_setting(app: &Shared) -> String {
    updater::repo_from(app.inner.lock().unwrap().settings["updateUrl"].as_str().unwrap_or(""))
}
pub async fn check_update(app: &Shared) -> Value {
    let repo = repo_setting(app);
    let r = tokio::task::spawn_blocking({
        let repo = repo.clone();
        move || updater::check(&repo)
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    let info = match r {
        Ok(v) => v,
        Err(e) => json!({ "configured": true, "current": updater::current_version(), "error": e }),
    };
    app.inner.lock().unwrap().update_info = info.clone();
    info
}
async fn api_update_check(State(app): State<Shared>) -> Response {
    json_resp(StatusCode::OK, check_update(&app).await)
}
async fn api_update_apply(State(app): State<Shared>) -> Response {
    let repo = repo_setting(&app);
    let r = tokio::task::spawn_blocking(move || updater::apply(&repo)).await.unwrap_or_else(|e| Err(e.to_string()));
    match r {
        Ok(version) => {
            let updated = version != updater::current_version();
            if updated {
                tokio::spawn(async {
                    tokio::time::sleep(Duration::from_millis(800)).await; // let the response reach the browser first
                    updater::spawn_new_copy();
                    std::process::exit(0);
                });
            }
            json_resp(StatusCode::OK, json!({ "ok": true, "restarting": updated, "updated": if updated { 1 } else { 0 }, "version": version }))
        }
        Err(e) => json_resp(StatusCode::INTERNAL_SERVER_ERROR, json!({ "ok": false, "error": e })),
    }
}
async fn api_install_gsi(State(app): State<Shared>, body: Bytes) -> Response {
    let b = body_json(&body);
    let token = app.inner.lock().unwrap().settings["token"].as_str().unwrap_or("").to_string();
    json_resp(StatusCode::OK, installer::install(app.cfg.port, &token, b["dir"].as_str()))
}
/// Fake OpenDota for --demo
async fn mock_api(State(app): State<Shared>, UrlPath(rest): UrlPath<String>) -> Response {
    if !app.cfg.demo {
        return StatusCode::NOT_FOUND.into_response();
    }
    match mock::handle(&format!("/{rest}")) {
        Some(v) => json_resp(StatusCode::OK, v),
        None => json_resp(StatusCode::NOT_FOUND, json!({})),
    }
}

// ---------- static pages (embedded in the exe) ----------
fn mime_of(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "webmanifest" => "application/manifest+json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

async fn static_files(method: Method, uri: Uri) -> Response {
    if method != Method::GET {
        return StatusCode::NOT_FOUND.into_response(); // unknown POST/PUT/... routes
    }
    let path = uri.path();
    let rel = match path {
        "/" | "/panel" => "panel.html",
        "/setup" => "setup.html",
        "/overlay/landscape" | "/overlay/portrait" => "overlay.html",
        p => p.trim_start_matches('/'),
    };
    match Assets::get(rel) {
        Some(f) => (StatusCode::OK, [(CONTENT_TYPE, mime_of(rel)), (CACHE_CONTROL, "no-store")], f.data.into_owned()).into_response(),
        None => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

pub fn router(app: Shared) -> Router {
    Router::new()
        .route("/gsi", post(gsi_route))
        .route("/events", get(events))
        .route("/api/state", get(api_state))
        .route("/api/heroes", get(api_heroes))
        .route("/api/raw", get(api_raw))
        .route("/api/version", get(api_version))
        .route("/api/status", get(api_status))
        .route("/api/cfg", get(api_cfg))
        .route("/api/connect", post(api_connect))
        .route("/api/open", post(api_open))
        .route("/api/disconnect", post(api_disconnect))
        .route("/api/refresh", post(api_refresh))
        .route("/api/settings", post(api_settings))
        .route("/api/layout/reset", post(api_layout_reset))
        .route("/api/session/reset", post(api_session_reset))
        .route("/api/mmr", post(api_mmr))
        .route("/api/alert", post(api_alert))
        .route("/api/update/check", get(api_update_check))
        .route("/api/update/apply", post(api_update_apply))
        .route("/api/install-gsi", post(api_install_gsi))
        .route("/mock/api/*rest", get(mock_api))
        .fallback(static_files)
        .layer(axum::extract::DefaultBodyLimit::max(5_000_000))
        .with_state(app)
}

/// Open the panel in an app-style window (Edge --app mode = no tabs, looks like a desktop app).
pub fn open_app(url: &str) {
    use std::process::Command;
    if cfg!(windows) {
        let edge = installer::quiet(Command::new("cmd").args(["/c", "start", "", "msedge", &format!("--app={url}")])).status();
        if edge.map(|s| !s.success()).unwrap_or(true) {
            let _ = installer::quiet(Command::new("cmd").args(["/c", "start", "", url])).status();
        }
    } else if cfg!(target_os = "macos") {
        let _ = Command::new("open").arg(url).spawn();
    } else {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}
