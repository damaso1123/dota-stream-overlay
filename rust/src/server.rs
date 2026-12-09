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
use axum::extract::Request;
use axum::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE, ETAG, HOST, IF_NONE_MATCH, ORIGIN};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use futures_util::{Stream, StreamExt};
use rust_embed::RustEmbed;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tokio::sync::broadcast;
use tokio_stream::wrappers::BroadcastStream;

/// The overlay/panel web pages (../public) are baked into the exe at build time.
#[derive(RustEmbed)]
#[folder = "../public/"]
struct Assets;

pub struct Cfg {
    pub port: u16,
    pub host: String,        // the address we listen on (127.0.0.1 = only this PC)
    pub update_repo: String, // "owner/name" on GitHub: the ONLY place updates come from (set by --update-repo, never by a web page)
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
    bc_pending: bool,
    save_pending: bool,
}

pub struct App {
    pub cfg: Cfg,
    pub inner: Mutex<Inner>,
    pub tx: broadcast::Sender<Msg>,
    sse_clients: AtomicUsize, // open /events connections (capped so a runaway page can't exhaust memory)
    ui_open: AtomicUsize,     // control-panel windows currently open (OBS sources and previews do not count)
}
impl App {
    /// Lock the shared state. If some earlier task panicked while holding it, keep going with the data anyway
    /// instead of crashing every later request ("lock poisoning" would otherwise take the whole server down).
    pub fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }
}
pub type Shared = Arc<App>;

fn disconnected() -> Value {
    json!({ "connected": false, "mode": "idle", "phase": "none" })
}

// ---------- settings (saved to data/settings.json) ----------
fn default_settings() -> Value {
    use rand::Rng;
    let token: String = (0..16).map(|_| format!("{:02x}", rand::thread_rng().gen::<u8>())).collect(); // 128 bits
    json!({
        "accountId": null,
        "token": token,
        "opendotaKey": "",
        "calibrate": false,
        "theme": { "accent": "#d4a84b", "accent2": "#66c0f4", "opacity": 0.9 },
        "mmr": { "current": null, "perMatch": 25, "auto": false },
        "session": { "wins": 0, "losses": 0, "startedAt": now_ms(), "startMmr": null, "results": [], "lastCounted": null },
        "setupDone": false,
        "quitOnClose": true, // closing the control panel window stops the whole app
        "autoUpdate": true,  // install new versions by itself when you are not in a match
        "platform": "both", // tiktok | obs | both (chosen in the setup wizard)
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
    if let Some(o) = s.as_object_mut() {
        o.remove("updateUrl"); // the update source is fixed now (see Cfg::update_repo); old files may still carry one
    }
    // A hand-edited or old file with a bad value: reset only that part, so one typo can't lock every later change.
    if !valid_settings(&s) {
        let fresh = default_settings();
        let token = s["token"].clone();
        for k in ["theme", "mmr", "calibrate", "setupDone", "platform", "opendotaKey", "screen", "widgets", "layout", "quitOnClose", "autoUpdate"] {
            let mut probe = fresh.clone();
            probe[k] = s[k].clone();
            if !valid_settings(&probe) {
                s[k] = fresh[k].clone();
            }
        }
        if !s["token"].is_string() {
            s["token"] = if token.is_string() { token } else { fresh["token"].clone() };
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
        sse_clients: AtomicUsize::new(0),
        ui_open: AtomicUsize::new(0),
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
            bc_pending: false,
            save_pending: false,
        }),
    })
}

// ---------- settings validation ----------
// Every change from the browser is merged into a COPY and only kept if the copy still looks right.
// That stops garbage (wrong types, giant values, CSS tricks in colours) from ever being stored.
fn is_num(v: &Value, lo: f64, hi: f64) -> bool {
    v.as_f64().map_or(false, |x| x.is_finite() && x >= lo && x <= hi)
}
fn field_ok(o: &Value, k: &str, f: impl Fn(&Value) -> bool) -> bool {
    o.get(k).map_or(true, f) // a missing field is fine, a present one must be valid
}
fn key_ok(k: &str) -> bool {
    !k.is_empty() && k.len() <= 40 && k.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}
fn hex_color(v: &Value) -> bool {
    v.as_str().map_or(false, |s| s.starts_with('#') && (4..=9).contains(&s.len()) && s[1..].bytes().all(|b| b.is_ascii_hexdigit()))
}

pub fn valid_settings(s: &Value) -> bool {
    if s.to_string().len() > 100_000 {
        return false;
    }
    let (t, m) = (&s["theme"], &s["mmr"]);
    if !t.is_object() || !hex_color(&t["accent"]) || !hex_color(&t["accent2"]) || !is_num(&t["opacity"], 0.0, 1.0) {
        return false;
    }
    if !m.is_object() || !(m["current"].is_null() || is_num(&m["current"], -1000.0, 20000.0)) || !is_num(&m["perMatch"], 0.0, 500.0) || !m["auto"].is_boolean() {
        return false;
    }
    if !s["quitOnClose"].is_boolean() || !s["autoUpdate"].is_boolean() {
        return false;
    }
    if !s["calibrate"].is_boolean() || !s["setupDone"].is_boolean() || !matches!(s["platform"].as_str(), Some("tiktok" | "obs" | "both")) {
        return false;
    }
    if !s["opendotaKey"].as_str().map_or(false, |k| k.len() <= 80 && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')) {
        return false;
    }
    for l in ["landscape", "portrait"] {
        let sc = &s["screen"][l];
        let (Some(widgets), Some(layout)) = (s["widgets"][l].as_object(), s["layout"][l].as_object()) else { return false };
        if !sc.is_object() || !field_ok(sc, "w", |v| is_num(v, 100.0, 16000.0)) || !field_ok(sc, "h", |v| is_num(v, 100.0, 16000.0)) || !field_ok(sc, "auto", Value::is_boolean) {
            return false;
        }
        for name in ["game", "mapView"] {
            let Some(b) = sc.get(name) else { continue };
            if !b.is_object() {
                return false;
            }
            for k in ["x", "y", "w", "h"] {
                if !field_ok(b, k, |v| is_num(v, -20000.0, 20000.0)) {
                    return false;
                }
            }
            if !field_ok(b, "zoom", |v| is_num(v, 0.1, 20.0)) || !field_ok(b, "fx", |v| is_num(v, 0.0, 1.0)) || !field_ok(b, "fy", |v| is_num(v, 0.0, 1.0)) || !field_ok(b, "on", Value::is_boolean) {
                return false;
            }
        }
        for (id, w) in widgets {
            let mode_ok = |v: &Value| matches!(v.as_str(), Some("always" | "game" | "idle" | "post" | "mini" | "draft"));
            if !key_ok(id) || !w.is_object() || !field_ok(w, "on", Value::is_boolean) || !field_ok(w, "mode", mode_ok) {
                return false;
            }
        }
        for (id, p) in layout {
            if !key_ok(id) || !p.is_object() || !["x", "y", "w", "s"].iter().all(|k| field_ok(p, k, |v| is_num(v, -20000.0, 20000.0))) {
                return false;
            }
        }
    }
    let src = &s["screen"]["src"];
    src.is_object() && is_num(&src["w"], 100.0, 16000.0) && is_num(&src["h"], 100.0, 16000.0)
}

// ---------- who may talk to us ----------
// Any website you visit can try to call http://localhost:3737 (CSRF), or point its own domain at 127.0.0.1 (DNS rebinding).
// Two checks stop both: the Host header must be us, and a browser's Origin header (when there is one) must be us too.
fn request_allowed(cfg: &Cfg, h: &HeaderMap) -> bool {
    let host = h.get(HOST).and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    let any = matches!(cfg.host.as_str(), "0.0.0.0" | "::");
    let p = cfg.port;
    let own = if cfg.host.contains(':') { format!("[{}]:{p}", cfg.host) } else { format!("{}:{p}", cfg.host) };
    let allowed = [format!("localhost:{p}"), format!("127.0.0.1:{p}"), format!("[::1]:{p}"), own.to_ascii_lowercase()];
    if !any && !allowed.contains(&host) {
        return false;
    }
    match h.get(ORIGIN) {
        None => true, // not a browser cross-site request (Dota itself, Stream Deck, curl...)
        Some(o) => {
            let Some(rest) = o.to_str().ok().and_then(|o| o.strip_prefix("http://")) else { return false }; // "null" and https:// land here
            let oh = rest.trim_end_matches('/').to_ascii_lowercase();
            !oh.contains('/') && if any { oh == host } else { allowed.contains(&oh) }
        }
    }
}

// Pages may only run their own scripts; pictures may come from Valve's CDN and Steam avatars; nobody can frame us.
const CSP: &str = "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'";

async fn guard(State(app): State<Shared>, req: Request, next: Next) -> Response {
    let mut resp = if request_allowed(&app.cfg, req.headers()) {
        next.run(req).await
    } else {
        (StatusCode::FORBIDDEN, "Forbidden").into_response()
    };
    let is_html = resp.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).map_or(false, |v| v.starts_with("text/html"));
    let h = resp.headers_mut();
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    if is_html {
        h.insert("content-security-policy", HeaderValue::from_static(CSP));
    }
    resp
}

/// Compare two secrets without stopping at the first difference (so timing can't leak how much matched).
fn same_secret(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

/// Write settings to disk a moment later (batches bursts of changes into one write).
pub fn save_settings(app: &Shared) {
    {
        let mut g = app.lock();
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
        let mut g = app.lock();
        g.save_pending = false;
        serde_json::to_string_pretty(&g.settings).unwrap_or_default()
    };
    // write a temp file then rename it: a crash or power cut can never leave half a settings file behind
    let tmp = app.cfg.settings_file.with_extension("json.tmp");
    if write_private(&tmp, text.as_bytes()).is_ok() {
        let _ = std::fs::rename(&tmp, &app.cfg.settings_file);
    }
}

/// The settings file holds your GSI token, so on Linux/macOS only you can read it (0600).
fn write_private(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(path)?.write_all(data)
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
        let mut g = app.lock();
        if g.bc_pending {
            return;
        }
        g.bc_pending = true;
    }
    let app = app.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(140)).await;
        let msg = {
            let mut g = app.lock();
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
    app.lock().settings["accountId"] = json!(acc);
    save_settings(app);
    refresh_account(app).await;
    Ok(())
}

pub async fn refresh_account(app: &Shared) {
    let (acc_id, key, need_heroes) = {
        let g = app.lock();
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
                let mut g = app.lock();
                g.account = a;
                g.account_error = None;
            }
            if need_heroes {
                load_heroes(app).await;
            }
        }
        Err(e) => app.lock().account_error = Some(e),
    }
    broadcast(app);
}

pub async fn load_heroes(app: &Shared) {
    let key = app.lock().settings["opendotaKey"].as_str().unwrap_or("").to_string();
    let name = if app.cfg.demo { "heroes.demo.json" } else { "heroes.json" };
    let h = opendota::load_heroes(&app.cfg.od_base, &app.cfg.data_dir, &key, name).await;
    app.lock().heroes = h;
}

// ---------- GSI ----------
/// Everything that happens when Dota POSTs a payload. Returns what to do after the lock is released.
struct GsiOutcome {
    alerts: Vec<Value>,
    match_ended: bool,
    auto_connect: Option<String>,
    rejected: bool, // missing or wrong token
}

fn handle_gsi(app: &Shared, mut raw: Value) -> GsiOutcome {
    let mut g = app.lock();
    let mut out = GsiOutcome { alerts: vec![], match_ended: false, auto_connect: None, rejected: false };

    // The token in Dota's .cfg file proves the payload came from the Dota client we set up. No token, or a wrong one: drop it.
    let ok = raw["auth"]["token"].as_str().map_or(false, |t| same_secret(t, g.settings["token"].as_str().unwrap_or("")));
    if !ok {
        out.rejected = true;
        return out;
    }
    if let Some(o) = raw.as_object_mut() {
        o.remove("auth"); // never keep the token in anything we can show or send
    }
    g.last_gsi_at = now_ms();

    let last_counted = g.settings["session"]["lastCounted"].as_str().map(String::from);
    let norm = normalize(&raw);
    g.last_raw = raw; // moved, not cloned: this runs once a second
    let res = g.tracker.update(norm, last_counted.as_deref());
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
    let raw: Value = match serde_json::from_slice(&body) {
        Ok(v @ Value::Object(_)) => v,
        _ => return StatusCode::BAD_REQUEST,
    };
    let out = handle_gsi(&app, raw);
    if out.rejected {
        return StatusCode::UNAUTHORIZED;
    }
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
        let mut g = app.lock();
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
/// Counts one open /events connection; gives the slot back when the connection ends.
struct SseSlot(Shared);
impl Drop for SseSlot {
    fn drop(&mut self) {
        self.0.sse_clients.fetch_sub(1, Ordering::SeqCst);
    }
}

async fn events(State(app): State<Shared>) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, StatusCode> {
    if app.sse_clients.fetch_add(1, Ordering::SeqCst) >= 50 {
        app.sse_clients.fetch_sub(1, Ordering::SeqCst);
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let slot = SseSlot(app.clone());
    let rx = app.tx.subscribe();
    let first = snapshot(&app.lock()).to_string(); // new overlays get the current state right away
    let updates = BroadcastStream::new(rx).filter_map(|m| async move {
        match m {
            Ok(Msg::Snapshot(s)) => Some(Ok(Event::default().data(s))),
            Ok(Msg::Alert(s)) => Some(Ok(Event::default().event("alert").data(s))),
            Err(_) => None, // this client lagged behind; the next snapshot catches it up
        }
    });
    let stream = futures_util::stream::once(async move { Ok(Event::default().data(first)) }).chain(updates).map(move |e| {
        let _keep = &slot; // the slot lives exactly as long as this stream
        e
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)).text("ping")))
}

async fn api_state(State(app): State<Shared>) -> Response {
    json_resp(StatusCode::OK, snapshot(&app.lock()))
}
async fn api_heroes(State(app): State<Shared>) -> Response {
    json_resp(StatusCode::OK, app.lock().heroes.clone())
}
async fn api_raw(State(app): State<Shared>) -> Response {
    let g = app.lock();
    json_resp(StatusCode::OK, if g.last_raw.is_null() { json!({}) } else { g.last_raw.clone() })
}
async fn api_version() -> Response {
    json_resp(StatusCode::OK, json!({ "version": updater::current_version() }))
}
/// The Windows exe has no console window to close, so the panel's Quit button ends the program (settings are saved first).
async fn api_quit(State(app): State<Shared>) -> Response {
    write_settings_now(&app);
    tokio::spawn(async {
        tokio::time::sleep(Duration::from_millis(300)).await; // let this reply reach the browser first
        std::process::exit(0);
    });
    ok()
}
async fn api_status(State(app): State<Shared>) -> Response {
    let g = app.lock();
    let s = &g.settings;
    let player_id = &g.live["player"]["accountId"];
    json_resp(StatusCode::OK, json!({
        "demo": app.cfg.demo, "port": app.cfg.port, "gsiConnected": g.live["connected"],
        "lastGsiAgo": if g.last_gsi_at > 0 { json!(now_ms().saturating_sub(g.last_gsi_at)) } else { Value::Null },
        "gsiAccountId": if truthy(player_id) { player_id.clone() } else { Value::Null },
        "accountId": s["accountId"], "accountError": g.account_error,
        "mode": g.live["mode"], "phase": g.live["phase"], "calibrate": s["calibrate"], "mmr": s["mmr"], "theme": s["theme"],
        "opendotaKey": truthy(&s["opendotaKey"]), "widgets": s["widgets"], "screen": s["screen"],
        "setupDone": s["setupDone"], "platform": s["platform"], "quitOnClose": s["quitOnClose"], "autoUpdate": s["autoUpdate"],
        "version": updater::current_version(), "updateUrl": app.cfg.update_repo,
        "update": g.update_info,
    }))
}
async fn api_cfg(State(app): State<Shared>) -> Response {
    let token = app.lock().settings["token"].as_str().unwrap_or("").to_string();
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
            let g = app.lock();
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
        let mut g = app.lock();
        g.settings["accountId"] = Value::Null;
        g.account = Value::Null;
    }
    save_settings(&app);
    broadcast(&app);
    ok()
}
async fn api_refresh(State(app): State<Shared>) -> Response {
    refresh_account(&app).await;
    let err = app.lock().account_error.clone();
    json_resp(StatusCode::OK, json!({ "ok": err.is_none(), "error": err }))
}
async fn api_settings(State(app): State<Shared>, body: Bytes) -> Response {
    let b: Value = serde_json::from_slice(&body).unwrap_or(Value::Null); // strict here: broken JSON is an error, not "no changes"
    if !b.is_object() {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "Invalid settings value." }));
    }
    let accepted = {
        let mut g = app.lock();
        // partial update into a COPY; only these keys are allowed (the update source and file paths are not among them on purpose)
        let mut next = g.settings.clone();
        for k in ["theme", "widgets", "layout", "mmr", "calibrate", "opendotaKey", "screen", "setupDone", "platform", "quitOnClose", "autoUpdate"] {
            if let Some(v) = b.get(k) {
                if v.is_object() && next[k].is_object() {
                    deep_merge(&mut next[k], v);
                } else {
                    next[k] = v.clone();
                }
            }
        }
        let good = valid_settings(&next);
        if good {
            g.settings = next;
        }
        good
    };
    if !accepted {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "Invalid settings value." }));
    }
    save_settings(&app);
    broadcast(&app);
    ok()
}
async fn api_layout_reset(State(app): State<Shared>, body: Bytes) -> Response {
    let b = body_json(&body);
    if let Some(l @ ("landscape" | "portrait")) = b["layout"].as_str() {
        let mut g = app.lock();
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
        let mut g = app.lock();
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
        let mut g = app.lock();
        if let Some(n) = b["set"].as_f64().filter(|n| (-1000.0..=20000.0).contains(n)) {
            g.settings["mmr"]["current"] = json!(n as i64);
            if g.settings["session"]["startMmr"].is_null() {
                g.settings["session"]["startMmr"] = json!(n as i64);
            }
        }
        if let (Some(d), Some(c)) = (b["delta"].as_f64().filter(|d| d.abs() <= 1000.0), g.settings["mmr"]["current"].as_f64()) {
            g.settings["mmr"]["current"] = json!((c + d).clamp(-1000.0, 20000.0) as i64);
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
    // the kind ends up in a CSS class on the overlay, so keep it to short plain words
    let kind: String = if truthy(&b["kind"]) { js_string(&b["kind"]) } else { "custom".to_string() }.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').take(20).collect();
    let kind = if kind.is_empty() { "custom".to_string() } else { kind };
    push_alert(&app, &json!({ "kind": kind, "title": cut(&b["title"], "ALERT", 40), "sub": cut(&b["sub"], "", 80) }));
    ok()
}
fn repo_setting(app: &Shared) -> String {
    app.cfg.update_repo.clone()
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
    app.lock().update_info = info.clone();
    info
}
async fn api_update_check(State(app): State<Shared>) -> Response {
    json_resp(StatusCode::OK, check_update(&app).await)
}
/// Download, check and swap the exe, then start the new copy and stop this one. Returns (new version, restarting).
pub async fn apply_update(app: &Shared) -> Result<(String, bool), String> {
    let repo = repo_setting(app);
    let version = tokio::task::spawn_blocking(move || updater::apply(&repo)).await.unwrap_or_else(|e| Err(e.to_string()))?;
    let updated = version != updater::current_version();
    if updated {
        write_settings_now(app);
        tokio::spawn(async {
            tokio::time::sleep(Duration::from_millis(800)).await; // let the response reach the browser first
            updater::spawn_new_copy();
            std::process::exit(0);
        });
    }
    Ok((version, updated))
}

async fn api_update_apply(State(app): State<Shared>) -> Response {
    match apply_update(&app).await {
        Ok((version, updated)) => json_resp(StatusCode::OK, json!({ "ok": true, "restarting": updated, "updated": if updated { 1 } else { 0 }, "version": version })),
        Err(e) => json_resp(StatusCode::INTERNAL_SERVER_ERROR, json!({ "ok": false, "error": e })),
    }
}

/// A control-panel window just loaded.
async fn api_ui_open(State(app): State<Shared>) -> Response {
    app.ui_open.fetch_add(1, Ordering::SeqCst);
    ok()
}

/// A control-panel window is closing (the page tells us as it goes away). If it was the last one and no new one opens within a few
/// seconds (a refresh opens one straight away), the whole app stops, so there is no separate Quit step.
async fn api_ui_closing(State(app): State<Shared>) -> Response {
    let was_last = app.ui_open.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1)).map_or(false, |prev| prev == 1);
    if was_last && app.lock().settings["quitOnClose"] == true {
        let app = app.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(4)).await;
            if app.ui_open.load(Ordering::SeqCst) == 0 && app.lock().settings["quitOnClose"] == true {
                write_settings_now(&app);
                std::process::exit(0);
            }
        });
    }
    ok()
}
async fn api_install_gsi(State(app): State<Shared>, body: Bytes) -> Response {
    let _ = body; // no options accepted: a web page must never choose where files get written
    let token = app.lock().settings["token"].as_str().unwrap_or("").to_string();
    json_resp(StatusCode::OK, installer::install(app.cfg.port, &token, None))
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

async fn static_files(method: Method, uri: Uri, headers: HeaderMap) -> Response {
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
        Some(f) => {
            // "no-cache" = the browser may keep the file but must ask us first; the ETag makes that ask cost almost nothing (304)
            let etag = format!("\"{}\"", f.metadata.sha256_hash().iter().take(8).map(|b| format!("{b:02x}")).collect::<String>());
            let mut resp = if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok()) == Some(etag.as_str()) {
                StatusCode::NOT_MODIFIED.into_response()
            } else {
                let mut r = f.data.into_response();
                r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static(mime_of(rel)));
                r
            };
            resp.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            if let Ok(v) = HeaderValue::from_str(&etag) {
                resp.headers_mut().insert(ETAG, v);
            }
            resp
        }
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
        .route("/api/quit", post(api_quit))
        .route("/api/ui/open", post(api_ui_open))
        .route("/api/ui/closing", post(api_ui_closing))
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
        .layer(axum::extract::DefaultBodyLimit::max(1_000_000))
        .layer(middleware::from_fn_with_state(app.clone(), guard))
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

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(host: &str) -> Cfg {
        Cfg { port: 3737, host: host.into(), update_repo: updater::DEFAULT_REPO.into(), demo: true, data_dir: ".".into(), settings_file: "x.json".into(), od_base: String::new() }
    }
    fn headers(host: Option<&str>, origin: Option<&str>) -> HeaderMap {
        let mut h = HeaderMap::new();
        if let Some(v) = host {
            h.insert(HOST, v.parse().unwrap());
        }
        if let Some(v) = origin {
            h.insert(ORIGIN, v.parse().unwrap());
        }
        h
    }

    #[test]
    fn default_settings_are_valid() {
        assert!(valid_settings(&default_settings()));
    }

    #[test]
    fn garbage_settings_are_rejected() {
        let good = default_settings();
        let bad: Vec<(&str, Value)> = vec![
            ("theme", json!({ "accent": "red;}</style><script>", "accent2": "#66c0f4", "opacity": 0.9 })),
            ("theme", json!({ "accent": "#d4a84b", "accent2": "#66c0f4", "opacity": 5 })),
            ("mmr", json!({ "current": 1e30, "perMatch": 25, "auto": false })),
            ("platform", json!("evil")),
            ("calibrate", json!("yes")),
            ("opendotaKey", json!("a b<script>")),
            ("screen", json!({ "src": { "w": 1920, "h": 1080 }, "landscape": { "game": { "zoom": -3 } }, "portrait": {} })),
            ("screen", json!({ "src": { "w": 1920, "h": 1080 }, "landscape": { "w": "wide" }, "portrait": {} })),
            ("widgets", json!({ "landscape": { "Bad Key!": {} }, "portrait": {} })),
            ("widgets", json!({ "landscape": { "clock": { "mode": "sometimes" } }, "portrait": {} })),
            ("layout", json!({ "landscape": { "clock": { "x": "left" } }, "portrait": {} })),
            ("layout", json!(5)),
        ];
        for (k, v) in bad {
            let mut s = good.clone();
            s[k] = v.clone();
            assert!(!valid_settings(&s), "{k} = {v}");
        }
        let mut huge = good.clone();
        huge["layout"]["landscape"] = json!({ "a": { "x": 1 }, "pad": { "x": 1 } });
        huge["opendotaKey"] = json!("a".repeat(81));
        assert!(!valid_settings(&huge));
    }

    #[test]
    fn real_panel_changes_are_accepted() {
        let mut s = default_settings();
        s["screen"]["landscape"] = json!({ "auto": false, "game": { "x": 0, "y": 0, "w": 1920, "h": 1080, "zoom": 1.5, "fx": 0.5, "fy": 0.5 }, "mapView": { "on": true, "x": 1500, "y": 700, "w": 300, "h": 290 } });
        s["widgets"]["portrait"] = json!({ "clock": { "on": false }, "profile": { "mode": "idle" } });
        s["layout"]["portrait"] = json!({ "clock": { "x": 10, "y": 20, "s": 0.8, "w": 400 } });
        s["theme"] = json!({ "accent": "#fff", "accent2": "#66c0f4", "opacity": 0.5 });
        s["mmr"]["current"] = json!(4200);
        assert!(valid_settings(&s));
    }

    #[test]
    fn foreign_hosts_and_origins_are_blocked() {
        let c = cfg("127.0.0.1");
        assert!(request_allowed(&c, &headers(Some("127.0.0.1:3737"), None)));
        assert!(request_allowed(&c, &headers(Some("localhost:3737"), Some("http://localhost:3737"))));
        assert!(request_allowed(&c, &headers(Some("127.0.0.1:3737"), Some("http://127.0.0.1:3737"))));
        assert!(!request_allowed(&c, &headers(Some("evil.example.com"), None)), "DNS rebinding");
        assert!(!request_allowed(&c, &headers(Some("evil.example.com:3737"), None)));
        assert!(!request_allowed(&c, &headers(None, None)), "no Host header");
        assert!(!request_allowed(&c, &headers(Some("localhost:3737"), Some("https://evil.example"))), "CSRF");
        assert!(!request_allowed(&c, &headers(Some("localhost:3737"), Some("http://evil.example"))));
        assert!(!request_allowed(&c, &headers(Some("localhost:3737"), Some("null"))));
        assert!(!request_allowed(&c, &headers(Some("localhost:3737"), Some("http://localhost:3737.evil.example"))));
        assert!(!request_allowed(&c, &headers(Some("localhost:3737"), Some("http://localhost:3737/x"))));
        assert!(!request_allowed(&c, &headers(Some("localhost:3737"), Some("https://localhost:3737"))));
    }

    #[test]
    fn listening_on_all_interfaces_still_checks_origin() {
        let c = cfg("0.0.0.0");
        assert!(request_allowed(&c, &headers(Some("192.168.1.5:3737"), Some("http://192.168.1.5:3737"))));
        assert!(!request_allowed(&c, &headers(Some("192.168.1.5:3737"), Some("http://evil.example"))));
    }

    #[test]
    fn gsi_needs_the_right_token() {
        let (tx, _) = broadcast::channel(4);
        let app: Shared = Arc::new(App {
            cfg: cfg("127.0.0.1"),
            tx,
            sse_clients: AtomicUsize::new(0),
        ui_open: AtomicUsize::new(0),
            inner: Mutex::new(Inner {
                settings: default_settings(),
                live: disconnected(),
                last_gsi_at: 0,
                last_raw: Value::Null,
                account: Value::Null,
                account_error: None,
                heroes: json!({}),
                last_match: Value::Null,
                update_info: Value::Null,
                tracker: Tracker::new(),
                bc_pending: false,
                save_pending: false,
            }),
        });
        let token = app.lock().settings["token"].as_str().unwrap().to_string();
        assert_eq!(token.len(), 32);
        assert!(handle_gsi(&app, json!({ "map": {} })).rejected, "no token");
        assert!(handle_gsi(&app, json!({ "auth": { "token": "nope" }, "map": {} })).rejected, "wrong token");
        assert!(handle_gsi(&app, json!({ "auth": { "token": 5 }, "map": {} })).rejected, "token of the wrong type");
        assert!(app.lock().last_raw.is_null(), "rejected payloads must not be kept");
        assert!(!handle_gsi(&app, json!({ "auth": { "token": token }, "map": { "matchid": "1" } })).rejected);
        assert!(app.lock().last_raw["auth"].is_null(), "the token must be stripped from stored data");
        assert_eq!(app.lock().last_raw["map"]["matchid"], "1");
    }

    #[test]
    fn poisoned_lock_does_not_take_the_server_down() {
        let (tx, _) = broadcast::channel(4);
        let app: Shared = Arc::new(App {
            cfg: cfg("127.0.0.1"),
            tx,
            sse_clients: AtomicUsize::new(0),
        ui_open: AtomicUsize::new(0),
            inner: Mutex::new(Inner {
                settings: default_settings(), live: disconnected(), last_gsi_at: 0, last_raw: Value::Null, account: Value::Null, account_error: None,
                heroes: json!({}), last_match: Value::Null, update_info: Value::Null, tracker: Tracker::new(), bc_pending: false, save_pending: false,
            }),
        });
        let a = app.clone();
        let _ = std::thread::spawn(move || {
            let _g = a.lock();
            panic!("simulated crash while holding the lock");
        })
        .join();
        assert!(app.inner.is_poisoned());
        assert_eq!(app.lock().settings["platform"], "both"); // still usable
    }

    #[test]
    fn bad_saved_settings_are_repaired_not_trusted() {
        let dir = std::env::temp_dir().join(format!("dota-overlay-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("s.json");
        std::fs::write(&f, r##"{"token":"abcd1234abcd1234","updateUrl":"http://evil.example","theme":{"accent":"nope"},"platform":"tiktok"}"##).unwrap();
        let s = load_settings(&f);
        assert!(valid_settings(&s));
        assert!(s.get("updateUrl").is_none(), "old update source must be dropped");
        assert_eq!(s["theme"]["accent"], "#d4a84b", "bad theme reset");
        assert_eq!(s["platform"], "tiktok", "good values kept");
        assert_eq!(s["token"], "abcd1234abcd1234", "token kept so the Dota config keeps working");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
