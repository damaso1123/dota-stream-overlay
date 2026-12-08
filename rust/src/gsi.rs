//! gsi.rs - everything about Dota 2 "Game State Integration" (GSI).
//!
//! While you play, Dota POSTs a big JSON blob to a URL from a .cfg file (about once a second).
//! Two jobs here:
//!   1. `normalize(raw)`   - turn Dota's messy JSON into a small, clean "live" object
//!   2. `Tracker::update`  - compare with the previous state to detect EVENTS
//!                           (kills, deaths, multi-kills, Roshan, match end)
//!
//! This is a straight port of lib/gsi.js, field names included, so the overlay pages in public/ work unchanged.
//! Tweak the numbers in `cfg` when a patch changes them.

use crate::util::{js_string, num, numv, truthy};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

mod cfg {
    pub const MULTI_KILL_WINDOW: f64 = 18.0; // seconds between kills to chain a double/triple/...
    // Roshan (patch 7.42): first respawn is 8:00 to 11:00; the base then drops 1:00 with every kill, down to 5:00.
    pub const ROSH_BASE: f64 = 8.0 * 60.0; // earliest respawn after the FIRST kill
    pub const ROSH_STEP: f64 = 60.0; // base respawn shrinks by this much per extra kill
    pub const ROSH_FLOOR: f64 = 5.0 * 60.0; // base never goes below this
    pub const ROSH_WINDOW: f64 = 3.0 * 60.0; // random part on top of the base
    pub const AEGIS_LIFETIME: f64 = 5.0 * 60.0; // Aegis expires this long after pickup
    // Rune schedule in CLOCK seconds: (first spawn, repeat interval). Verify against the current patch.
    pub const BOUNTY: (f64, f64) = (0.0, 180.0);
    pub const POWER: (f64, f64) = (360.0, 120.0);
    pub const WISDOM: (f64, f64) = (420.0, 420.0);
}

fn multi_name(n: i64) -> Option<&'static str> {
    match n {
        2 => Some("DOUBLE KILL"),
        3 => Some("TRIPLE KILL"),
        4 => Some("ULTRA KILL"),
        5 => Some("RAMPAGE"),
        _ => None,
    }
}

fn streak_name(n: i64) -> Option<&'static str> {
    match n {
        3 => Some("Killing Spree"),
        4 => Some("Dominating"),
        5 => Some("Mega Kill"),
        6 => Some("Unstoppable"),
        7 => Some("Wicked Sick"),
        8 => Some("Monster Kill"),
        9 => Some("Godlike"),
        10 => Some("Beyond Godlike"),
        _ => None,
    }
}

/// Dota's internal game states -> our simple phases
fn phase_of(state: &str) -> &'static str {
    match state {
        "DOTA_GAMERULES_STATE_INIT"
        | "DOTA_GAMERULES_STATE_WAIT_FOR_PLAYERS_TO_LOAD"
        | "DOTA_GAMERULES_STATE_WAIT_FOR_MAP_TO_LOAD"
        | "DOTA_GAMERULES_STATE_CUSTOM_GAME_SETUP" => "loading",
        "DOTA_GAMERULES_STATE_HERO_SELECTION" | "DOTA_GAMERULES_STATE_PLAYER_DRAFT" => "draft",
        "DOTA_GAMERULES_STATE_STRATEGY_TIME" | "DOTA_GAMERULES_STATE_TEAM_SHOWCASE" => "strategy",
        "DOTA_GAMERULES_STATE_PRE_GAME" => "pregame",
        "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS" => "playing",
        "DOTA_GAMERULES_STATE_POST_GAME" | "DOTA_GAMERULES_STATE_DISCONNECT" => "postgame",
        _ => "other",
    }
}

fn hero_short(name: &Value) -> String {
    js_string(name).trim_start_matches("npc_dota_hero_").to_string()
}

fn match_id(map: &Value) -> String {
    // Hero Demo reports matchid "0" or nothing at all; keep a stable id so we don't restart tracking
    if truthy(&map["matchid"]) {
        js_string(&map["matchid"])
    } else {
        "local".to_string()
    }
}

/// One inventory slot -> {name, short, cd, charges, can}, or null when the slot is empty.
fn pick_item(o: &Value) -> Value {
    let name = match o["name"].as_str() {
        Some(n) if !n.is_empty() && n != "empty" => n,
        _ => return Value::Null,
    };
    // JS: o.charges ?? o.item_charges  (first one that is not null/undefined)
    let charges = if o["charges"].is_null() { &o["item_charges"] } else { &o["charges"] };
    json!({
        "name": name,
        "short": name.trim_start_matches("item_"),
        "cd": numv(num(&o["cooldown"], 0.0)),
        "charges": numv(num(charges, 0.0)),
        "can": o["can_cast"] != Value::Bool(false),
    })
}

fn pick_abilities(raw: &Value) -> Value {
    let mut out = Vec::new();
    for i in 0..12 {
        let a = &raw[format!("ability{i}").as_str()];
        let name = match a["name"].as_str() {
            Some(n) if !n.is_empty() => n,
            _ => continue,
        };
        // skip talents / hidden helper abilities: /hidden|attribute_bonus|special_bonus|^plus_/
        if name.contains("hidden") || name.contains("attribute_bonus") || name.contains("special_bonus") || name.starts_with("plus_") {
            continue;
        }
        out.push(json!({
            "name": name, "lvl": numv(num(&a["level"], 0.0)), "cd": numv(num(&a["cooldown"], 0.0)),
            "can": a["can_cast"] != Value::Bool(false), "passive": truthy(&a["passive"]), "ult": truthy(&a["ultimate"]),
        }));
    }
    out.truncate(6);
    Value::Array(out)
}

/// raw GSI JSON -> clean live object. Every field is optional: Dota changes things between patches.
pub fn normalize(raw: &Value) -> Value {
    let map = &raw["map"];
    let p = &raw["player"];
    let h = &raw["hero"];
    let it = &raw["items"];

    // A game_state is what really means "a game exists" (matchid can be 0 in Hero Demo).
    if !truthy(&map["game_state"]) {
        return json!({ "connected": true, "mode": "idle", "phase": "none" });
    }

    // When you spectate / watch a replay, Dota nests players under team2/team3 instead.
    let mode = if truthy(&p["team2"]) || truthy(&p["team3"]) {
        "spectating"
    } else if truthy(&p["team_name"]) {
        "playing"
    } else {
        "idle"
    };
    if mode != "playing" {
        return json!({ "connected": true, "mode": mode, "phase": "none", "matchId": match_id(map) });
    }

    let main: Vec<Value> = (0..6).map(|i| pick_item(&it[format!("slot{i}").as_str()])).collect();
    let backpack: Vec<Value> = (6..9).map(|i| pick_item(&it[format!("slot{i}").as_str()])).collect();

    let mut status = Vec::new();
    for (key, label) in [
        ("stunned", "STUNNED"),
        ("silenced", "SILENCED"),
        ("hexed", "HEXED"),
        ("disarmed", "DISARMED"),
        ("break", "BROKEN"),
        ("magicimmune", "BKB"),
        ("smoked", "SMOKED"),
    ] {
        if truthy(&h[key]) {
            status.push(json!(label));
        }
    }

    let n = |v: &Value| numv(num(v, 0.0));
    let or_empty = |v: &Value| if truthy(v) { v.clone() } else { json!("") };

    let win_team = match map["win_team"].as_str() {
        Some(t @ ("radiant" | "dire")) => json!(t), // Dota sends "none" until the game ends
        _ => Value::Null,
    };

    json!({
        "connected": true,
        "mode": mode,
        "phase": phase_of(map["game_state"].as_str().unwrap_or("")),
        "matchId": match_id(map),
        "clock": n(&map["clock_time"]),
        "gameTime": n(&map["game_time"]),
        "day": map["daytime"] != Value::Bool(false),
        "nightStalker": truthy(&map["nightstalker_night"]),
        "paused": truthy(&map["paused"]),
        "radiantScore": n(&map["radiant_score"]),
        "direScore": n(&map["dire_score"]),
        "winTeam": win_team,
        "roshState": if truthy(&map["roshan_state"]) { map["roshan_state"].clone() } else { Value::Null },
        "roshEnd": if map["roshan_state_end_seconds"].is_number() { map["roshan_state_end_seconds"].clone() } else { Value::Null },
        "team": p["team_name"],
        "player": {
            "accountId": if truthy(&p["accountid"]) { js_string(&p["accountid"]) } else { String::new() },
            "name": or_empty(&p["name"]), "slot": numv(num(&p["player_slot"], -1.0)),
            "kills": n(&p["kills"]), "deaths": n(&p["deaths"]), "assists": n(&p["assists"]),
            "lh": n(&p["last_hits"]), "dn": n(&p["denies"]), "killStreak": n(&p["kill_streak"]),
            "gold": n(&p["gold"]), "gpm": n(&p["gpm"]), "xpm": n(&p["xpm"]), "netWorth": n(&p["net_worth"]),
            "heroDamage": n(&p["hero_damage"]), "towerDamage": n(&p["tower_damage"]),
            "wardsPlaced": n(&p["wards_placed"]), "runes": n(&p["runes_activated"]), "stacks": n(&p["camps_stacked"]),
        },
        "hero": {
            "id": n(&h["id"]), "name": or_empty(&h["name"]), "short": hero_short(&h["name"]), "level": numv(num(&h["level"], 1.0)),
            "alive": h["alive"] != Value::Bool(false), "respawn": n(&h["respawn_seconds"]),
            "hp": n(&h["health"]), "maxHp": n(&h["max_health"]), "hpPct": n(&h["health_percent"]),
            "mp": n(&h["mana"]), "maxMp": n(&h["max_mana"]), "mpPct": n(&h["mana_percent"]),
            "buybackCost": n(&h["buyback_cost"]), "buybackCd": n(&h["buyback_cooldown"]),
            "scepter": truthy(&h["aghanims_scepter"]), "shard": truthy(&h["aghanims_shard"]), "status": status,
        },
        "items": { "main": main, "backpack": backpack, "neutral": pick_item(&it["neutral0"]), "tp": pick_item(&it["teleport0"]) },
        "abilities": pick_abilities(&raw["abilities"]),
        "events": if raw["events"].is_array() { raw["events"].clone() } else { json!([]) },
    })
}

/// Seconds until the next spawn of a repeating rune. `r` = (first spawn, interval), `t` = clock seconds.
fn next_rune(r: (f64, f64), t: f64) -> f64 {
    let (first, every) = r;
    if t < first {
        return first - t;
    }
    first + (((t - first) / every).floor() + 1.0) * every - t
}

/// Respawn window (earliest, latest) in seconds after Roshan's `deaths`-th kill in this match (7.42 rules).
fn rosh_window(deaths: u32) -> (f64, f64) {
    let lo = (cfg::ROSH_BASE - cfg::ROSH_STEP * deaths.saturating_sub(1) as f64).max(cfg::ROSH_FLOOR);
    (lo, lo + cfg::ROSH_WINDOW)
}

fn mmss(secs: f64) -> String {
    format!("{}:{:02}", (secs / 60.0) as i64, (secs % 60.0) as i64)
}

/// Roshan: prefer the game's own state; fall back to watching for the kill event.
fn rosh_status(live: &Value, killed_at: Option<f64>, deaths: u32) -> Value {
    let game_time = num(&live["gameTime"], 0.0);
    // the end value is "seconds left" or an absolute game time, so tell them apart
    let rem = |v: f64| if (0.0..=700.0).contains(&v) { v } else { v - game_time };
    let state = live["roshState"].as_str().unwrap_or("");
    let end = live["roshEnd"].as_f64();

    if state == "alive" {
        return json!({ "status": "alive" });
    }
    if let (true, Some(end)) = (state == "respawn_base", end) {
        let e = rem(end).max(0.0);
        return json!({ "status": "dead", "minLeft": numv(e), "maxLeft": numv(e + cfg::ROSH_WINDOW) });
    }
    if let (true, Some(end)) = (state == "respawn_variable", end) {
        return json!({ "status": "dead", "minLeft": 0, "maxLeft": numv(rem(end).max(0.0)) });
    }
    if let Some(at) = killed_at {
        let el = game_time - at;
        let (lo, hi) = rosh_window(deaths);
        if el < hi {
            return json!({ "status": "dead", "minLeft": numv((lo - el).max(0.0)), "maxLeft": numv(hi - el) });
        }
    }
    json!({ "status": "alive" })
}

/// What `Tracker::update` hands back to the server.
pub struct Update {
    pub live: Value,
    pub alerts: Vec<Value>,
    /// Set once, when a match ends: (won, match_id)
    pub match_end: Option<(bool, String)>,
}

/// Remembers the previous state so it can spot what changed.
pub struct Tracker {
    match_id: Option<String>,
    prev: Option<Value>,
    chain_n: i64,
    chain_last: f64,
    seen: HashSet<String>,
    rosh_killed_at: Option<f64>,
    rosh_deaths: u32, // Roshan kills seen in this match (each one shortens the next respawn)
    aegis_at: Option<f64>,
}

impl Tracker {
    pub fn new() -> Self {
        Tracker { match_id: None, prev: None, chain_n: 0, chain_last: -1e9, seen: HashSet::new(), rosh_killed_at: None, rosh_deaths: 0, aegis_at: None }
    }

    fn reset(&mut self, id: Option<String>) {
        *self = Tracker { match_id: id, ..Tracker::new() };
    }

    /// Feed one normalized state. `last_counted` = the match id the server already counted as a win/loss.
    pub fn update(&mut self, mut live: Value, last_counted: Option<&str>) -> Update {
        if live["mode"] != "playing" {
            self.prev = None;
            return Update { live, alerts: vec![], match_end: None };
        }
        let mut alerts: Vec<Value> = Vec::new();
        let mut match_end = None;

        let id = js_string(&live["matchId"]);
        if self.match_id.as_deref() != Some(id.as_str()) {
            self.reset(Some(id.clone()));
        }

        let first = self.prev.is_none(); // first payload of this match for us: don't fire alerts for old events
        let game_time = num(&live["gameTime"], 0.0);
        let my_slot = live["player"]["slot"].as_f64();

        // 1) events array (Roshan / Aegis)
        if let Some(events) = live["events"].as_array() {
            for ev in events {
                let key = ["event_type", "game_time", "player_id", "team"].map(|k| js_string(&ev[k])).join("|");
                if self.seen.len() > 5000 {
                    self.seen.clear(); // a match produces a handful of events; this is just a safety cap on memory
                }
                if !self.seen.insert(key) || first {
                    continue; // already seen, or an old event from before we started watching
                }
                match ev["event_type"].as_str() {
                    Some("roshan_killed") => {
                        self.rosh_killed_at = Some(game_time); // observation time: dodges any clock-offset doubts
                        self.rosh_deaths += 1;
                        let (lo, hi) = rosh_window(self.rosh_deaths);
                        alerts.push(json!({ "kind": "rosh", "title": "ROSHAN SLAIN", "sub": format!("Respawn window {} - {}", mmss(lo), mmss(hi)) }));
                    }
                    Some("aegis_picked_up") => {
                        self.aegis_at = Some(game_time);
                        if ev["player_id"].as_f64().is_some() && ev["player_id"].as_f64() == my_slot {
                            alerts.push(json!({ "kind": "aegis", "title": "AEGIS CLAIMED", "sub": "Expires in 5:00" }));
                        }
                    }
                    _ => {}
                }
            }
        }

        // 2) kills / deaths by diffing counters
        if let Some(prev) = &self.prev {
            if prev["phase"] == "playing" {
                let kills = num(&live["player"]["kills"], 0.0) as i64;
                let dk = kills - num(&prev["player"]["kills"], 0.0) as i64;
                if dk > 0 {
                    for _ in 0..dk {
                        self.chain_n = if game_time - self.chain_last <= cfg::MULTI_KILL_WINDOW { self.chain_n + 1 } else { 1 };
                        self.chain_last = game_time;
                    }
                    let multi = multi_name(self.chain_n.min(5));
                    let streak = streak_name((num(&live["player"]["killStreak"], 0.0) as i64).min(10));
                    alerts.push(json!({
                        "kind": if multi.is_some() { "multi" } else { "kill" },
                        "title": multi.unwrap_or("ENEMY SLAIN"), "sub": streak.unwrap_or(""), "n": self.chain_n,
                    }));
                }
                if num(&live["player"]["deaths"], 0.0) > num(&prev["player"]["deaths"], 0.0) {
                    let cost = js_string(&live["hero"]["buybackCost"]);
                    alerts.push(json!({ "kind": "death", "title": "YOU DIED", "sub": format!("Buyback {cost}g") }));
                }
            }
        }

        // 3) match end (counted once per match)
        if live["phase"] == "postgame" && live["winTeam"].is_string() && id != "0" && last_counted != Some(id.as_str()) {
            let won = live["winTeam"] == live["team"];
            match_end = Some((won, id.clone()));
            alerts.push(json!({
                "kind": if won { "win" } else { "loss" }, "title": if won { "VICTORY" } else { "DEFEAT" },
                "sub": if won { "GG, ancient destroyed" } else { "GG, next one" },
            }));
        }

        // 4) derived timers the overlay can draw directly
        let rosh = rosh_status(&live, self.rosh_killed_at, self.rosh_deaths);
        let aegis_left = self.aegis_at.map(|at| cfg::AEGIS_LIFETIME - (game_time - at)).unwrap_or(0.0);
        let clock = num(&live["clock"], 0.0);
        let obj: &mut Map<String, Value> = live.as_object_mut().expect("live is an object");
        obj.insert("rosh".into(), rosh);
        obj.insert("aegisLeft".into(), numv(if aegis_left > 0.0 { aegis_left } else { 0.0 }));
        obj.insert(
            "runes".into(),
            json!({ "bounty": numv(next_rune(cfg::BOUNTY, clock)), "power": numv(next_rune(cfg::POWER, clock)), "wisdom": numv(next_rune(cfg::WISDOM, clock)) }),
        );

        self.prev = Some(live.clone());
        Update { live, alerts, match_end }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload(kills: i64, t: i64) -> Value {
        json!({
            "map": { "game_state": "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS", "matchid": "1", "game_time": t, "clock_time": t - 90, "win_team": "none" },
            "player": { "team_name": "radiant", "kills": kills, "kill_streak": kills, "player_slot": 0 },
            "hero": { "id": 8, "name": "npc_dota_hero_juggernaut" },
        })
    }

    #[test]
    fn roshan_respawn_shrinks_each_kill_to_five_minutes() {
        assert_eq!(rosh_window(1), (480.0, 660.0)); // 8:00 - 11:00 on the first kill
        assert_eq!(rosh_window(2), (420.0, 600.0)); // 7:00 - 10:00
        assert_eq!(rosh_window(4), (300.0, 480.0)); // floor reached: 5:00 - 8:00
        assert_eq!(rosh_window(9), (300.0, 480.0)); // never below 5:00
        assert_eq!(mmss(420.0), "7:00");
    }

    #[test]
    fn menu_payload_is_idle() {
        assert_eq!(normalize(&json!({ "map": {} }))["mode"], "idle");
    }

    #[test]
    fn three_quick_kills_make_a_triple() {
        let mut t = Tracker::new();
        t.update(normalize(&payload(0, 100)), None);
        let a = t.update(normalize(&payload(1, 105)), None).alerts;
        assert_eq!(a[0]["title"], "ENEMY SLAIN");
        assert_eq!(t.update(normalize(&payload(2, 110)), None).alerts[0]["title"], "DOUBLE KILL");
        assert_eq!(t.update(normalize(&payload(3, 115)), None).alerts[0]["title"], "TRIPLE KILL");
        // a kill long after the window starts a new chain
        assert_eq!(t.update(normalize(&payload(4, 300)), None).alerts[0]["title"], "ENEMY SLAIN");
    }

    #[test]
    fn rune_timers() {
        assert_eq!(next_rune(cfg::POWER, 100.0), 260.0); // first power rune at 6:00
        assert_eq!(next_rune(cfg::BOUNTY, 100.0), 80.0); // every 3 minutes
    }

    #[test]
    fn win_is_counted_once() {
        let mut t = Tracker::new();
        let mut p = payload(0, 100);
        t.update(normalize(&p), None);
        p["map"]["game_state"] = json!("DOTA_GAMERULES_STATE_POST_GAME");
        p["map"]["win_team"] = json!("radiant");
        let first = t.update(normalize(&p), None);
        assert_eq!(first.match_end, Some((true, "1".to_string())));
        let again = t.update(normalize(&p), Some("1")); // the server has recorded match 1 by now
        assert_eq!(again.match_end, None);
    }
}
