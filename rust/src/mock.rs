//! mock.rs - a tiny fake OpenDota, used by `--demo` so you can see the whole overlay
//! working without playing a match or even having internet.

use crate::util::now_ms;
use serde_json::{json, Value};

const HEROES: [(i64, &str, &str); 10] = [
    (1, "antimage", "Anti-Mage"), (2, "axe", "Axe"), (5, "crystal_maiden", "Crystal Maiden"),
    (8, "juggernaut", "Juggernaut"), (11, "nevermind", "Shadow Fiend"), (14, "pudge", "Pudge"),
    (35, "sniper", "Sniper"), (41, "faceless_void", "Faceless Void"), (44, "phantom_assassin", "Phantom Assassin"),
    (48, "luna", "Luna"),
];

fn recent() -> Value {
    let now = (now_ms() / 1000) as i64;
    let pattern = [1, 1, 0, 1, 0, 0, 1, 1, 1, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]; // 1 = win
    Value::Array(
        pattern
            .iter()
            .enumerate()
            .map(|(i, w)| {
                let i = i as i64;
                let h = HEROES[((i * 3) % 10) as usize];
                json!({
                    "match_id": 7_000_000_000i64 + i, "hero_id": h.0, "player_slot": 0, "radiant_win": *w == 1,
                    "kills": 4 + ((i * 7) % 12), "deaths": 2 + ((i * 5) % 9), "assists": 6 + ((i * 3) % 14),
                    "duration": 1800 + i * 61, "start_time": now - (i + 1) * 3300,
                })
            })
            .collect(),
    )
}

/// `path` is what comes after /mock/api (e.g. "/players/123/wl").
pub fn handle(path: &str) -> Option<Value> {
    let p = path.trim_start_matches("/mock/api");
    if p == "/constants/heroes" {
        let mut o = serde_json::Map::new();
        for (id, name, loc) in HEROES {
            o.insert(id.to_string(), json!({ "id": id, "name": format!("npc_dota_hero_{name}"), "localized_name": loc }));
        }
        return Some(Value::Object(o));
    }
    if p.ends_with("/wl") {
        return Some(json!({ "win": 1243, "lose": 1198 }));
    }
    if p.ends_with("/recentMatches") {
        return Some(recent());
    }
    if p.ends_with("/heroes") {
        let rows = [(8, 212, 118), (44, 160, 91), (1, 120, 63), (48, 88, 41), (11, 70, 33)];
        return Some(Value::Array(rows.iter().map(|(h, g, w)| json!({ "hero_id": h.to_string(), "games": g, "win": w })).collect()));
    }
    if p.starts_with("/players/") && p[9..].chars().all(|c| c.is_ascii_digit()) && p.len() > 9 {
        return Some(json!({ "rank_tier": 53, "leaderboard_rank": null, "profile": { "personaname": "DemoPlayer", "avatarfull": "", "profileurl": "" } }));
    }
    None
}
