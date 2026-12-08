//! opendota.rs - the "connect your account" half.
//!
//! GSI only knows about the CURRENT match. Everything about your account (rank, lifetime wins,
//! recent matches, favourite heroes) comes from the free OpenDota API. Your Dota profile must have
//! "Expose Public Match Data" ON for match history to show.
//!
//! We use `ureq`, a small blocking HTTP client. Blocking calls would freeze an async server, so each
//! request runs on tokio's blocking thread pool (`spawn_blocking`).

use crate::util::now_ms;
use serde_json::{json, Map, Value};
use std::path::Path;
use std::time::Duration;

const STEAM64_OFFSET: u64 = 76_561_197_960_265_728;

/// Accepts a friend ID (Dota "Account ID"), a Dotabuff/OpenDota number, or a 64-bit SteamID.
/// Returns the account id string, or None.
pub fn parse_account_id(input: &str) -> Option<String> {
    let digits: String = input.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    if digits.len() >= 16 {
        let steam64: u64 = digits.parse().ok()?;
        return steam64.checked_sub(STEAM64_OFFSET).map(|v| v.to_string()); // steam64 -> account id
    }
    Some(digits)
}

/// GET one OpenDota endpoint as JSON.
async fn api(base: &str, path: &str, key: &str) -> Result<Value, String> {
    let mut url = format!("{base}{path}");
    if !key.is_empty() {
        url.push(if path.contains('?') { '&' } else { '?' });
        url.push_str("api_key=");
        url.push_str(key);
    }
    let shown = path.to_string();
    tokio::task::spawn_blocking(move || {
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(15)).user_agent("dota-stream-overlay").build();
        match agent.get(&url).call() {
            Ok(r) => r.into_json::<Value>().map_err(|e| e.to_string()),
            Err(ureq::Error::Status(code, _)) => Err(format!("OpenDota {code} for {shown}")),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Hero id -> {short, name}. Cached on disk for a week so we don't hammer the API.
pub async fn load_heroes(base: &str, data_dir: &Path, key: &str, file_name: &str) -> Value {
    let file = data_dir.join(file_name);
    let read_cache = || std::fs::read_to_string(&file).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok());
    if let Ok(meta) = std::fs::metadata(&file) {
        let fresh = meta.modified().ok().and_then(|m| m.elapsed().ok()).map(|age| age < Duration::from_secs(7 * 86_400)).unwrap_or(false);
        if fresh {
            if let Some(v) = read_cache() {
                return v;
            }
        }
    }
    match api(base, "/constants/heroes", key).await {
        Ok(all) => {
            let mut map = Map::new();
            if let Some(obj) = all.as_object() {
                for h in obj.values() {
                    let id = crate::util::js_string(&h["id"]);
                    let short = h["name"].as_str().unwrap_or("").trim_start_matches("npc_dota_hero_").to_string();
                    map.insert(id, json!({ "short": short, "name": h["localized_name"] }));
                }
            }
            let v = Value::Object(map);
            let _ = std::fs::write(&file, v.to_string());
            v
        }
        Err(_) => read_cache().unwrap_or_else(|| json!({})), // offline: use an old cache if there is one
    }
}

/// Everything the overlay shows about the account, fetched in parallel.
pub async fn fetch_account(base: &str, account_id: &str, key: &str) -> Result<Value, String> {
    let id = account_id;
    // (the paths are bound to variables first so they live as long as the requests do)
    let (p_prof, p_wl, p_recent, p_heroes) =
        (format!("/players/{id}"), format!("/players/{id}/wl"), format!("/players/{id}/recentMatches"), format!("/players/{id}/heroes?date=30"));
    let (prof, wl, recent, heroes) = tokio::join!(api(base, &p_prof, key), api(base, &p_wl, key), api(base, &p_recent, key), api(base, &p_heroes, key));
    let prof = prof?; // the profile is required; the rest is nice-to-have
    let wl = wl.ok();
    let recent = recent.unwrap_or_else(|_| json!([]));
    let heroes = heroes.unwrap_or_else(|_| json!([]));

    let recent_matches: Vec<Value> = recent
        .as_array()
        .map(|a| a.as_slice())
        .unwrap_or(&[])
        .iter()
        .take(20)
        .map(|m| {
            json!({
                "matchId": crate::util::js_string(&m["match_id"]),
                "heroId": m["hero_id"],
                // slots 0-127 are Radiant
                "won": (m["player_slot"].as_f64().unwrap_or(0.0) < 128.0) == crate::util::truthy(&m["radiant_win"]),
                "k": m["kills"], "d": m["deaths"], "a": m["assists"],
                "duration": m["duration"], "startTime": m["start_time"],
            })
        })
        .collect();

    let mut played: Vec<&Value> = heroes.as_array().map(|a| a.iter().filter(|h| h["games"].as_f64().unwrap_or(0.0) > 0.0).collect()).unwrap_or_default();
    played.sort_by(|a, b| b["games"].as_f64().partial_cmp(&a["games"].as_f64()).unwrap_or(std::cmp::Ordering::Equal)); // stable sort
    let top_heroes: Vec<Value> = played
        .iter()
        .take(5)
        .map(|h| json!({ "heroId": crate::util::js_string(&h["hero_id"]).parse::<i64>().unwrap_or(0), "games": h["games"], "wins": h["win"] }))
        .collect();

    let pr = &prof["profile"];
    let first = |keys: &[&str]| keys.iter().map(|k| &pr[*k]).find(|v| crate::util::truthy(v)).cloned();
    Ok(json!({
        "accountId": account_id,
        "profile": {
            "name": first(&["personaname", "name"]).unwrap_or_else(|| json!(format!("Player {account_id}"))),
            "avatar": first(&["avatarfull", "avatar"]).unwrap_or_else(|| json!("")),
            "rankTier": if crate::util::truthy(&prof["rank_tier"]) { prof["rank_tier"].clone() } else { Value::Null }, // e.g. 53 = Legend 3
            "leaderboard": if crate::util::truthy(&prof["leaderboard_rank"]) { prof["leaderboard_rank"].clone() } else { Value::Null },
            "url": first(&["profileurl"]).unwrap_or_else(|| json!("")),
        },
        "wl": wl.map(|w| json!({ "win": w["win"], "lose": w["lose"] })),
        "recent": recent_matches,
        "topHeroes": top_heroes,
        "fetchedAt": now_ms(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_ids() {
        assert_eq!(parse_account_id("123456789").as_deref(), Some("123456789"));
        assert_eq!(parse_account_id(" 12-34 ").as_deref(), Some("1234"));
        assert_eq!(parse_account_id("76561198083722517").as_deref(), Some("123456789")); // steam64 -> account id
        assert_eq!(parse_account_id("abc"), None);
        assert_eq!(parse_account_id(""), None);
    }
}
