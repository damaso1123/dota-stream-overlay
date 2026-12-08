'use strict';
/**
 * opendota.js - the "connect your account" half.
 *
 * GSI only knows about the CURRENT match. Everything about your account (rank,
 * lifetime wins, recent matches, favourite heroes) comes from the free OpenDota API.
 * Your Dota profile must have "Expose Public Match Data" ON for match history to show.
 */

const fs = require('fs');
const path = require('path');

const BASE = () => process.env.OPENDOTA_BASE || 'https://api.opendota.com/api';
const STEAM64_OFFSET = 76561197960265728n;

/** Accepts a friend ID (Dota "Account ID"), a Dotabuff/OpenDota number, or a 64-bit SteamID. Returns the account id string, or null. */
function parseAccountId(input) {
  const digits = String(input || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length >= 16) return (BigInt(digits) - STEAM64_OFFSET).toString(); // steam64 -> account id
  return digits;
}

async function api(p, key) {
  const url = BASE() + p + (key ? (p.includes('?') ? '&' : '?') + 'api_key=' + encodeURIComponent(key) : '');
  const res = await fetch(url, { headers: { 'user-agent': 'dota-stream-overlay' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`OpenDota ${res.status} for ${p}`);
  return res.json();
}

/** Hero id -> {short, name}. Cached on disk for a week so we don't hammer the API. */
async function loadHeroes(dataDir, key, name = 'heroes.json') {
  const file = path.join(dataDir, name);
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs < 7 * 864e5) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  try {
    const all = await api('/constants/heroes', key);
    const map = {};
    for (const h of Object.values(all)) map[h.id] = { short: String(h.name).replace(/^npc_dota_hero_/, ''), name: h.localized_name };
    fs.writeFileSync(file, JSON.stringify(map));
    return map;
  } catch (e) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
  }
}

/** Everything the overlay shows about the account, fetched in parallel. */
async function fetchAccount(accountId, key) {
  const id = encodeURIComponent(accountId);
  const [prof, wl, recent, heroes] = await Promise.all([
    api(`/players/${id}`, key),
    api(`/players/${id}/wl`, key).catch(() => null),
    api(`/players/${id}/recentMatches`, key).catch(() => []),
    api(`/players/${id}/heroes?date=30`, key).catch(() => []),
  ]);

  const recentMatches = (Array.isArray(recent) ? recent : []).slice(0, 20).map((m) => ({
    matchId: String(m.match_id),
    heroId: m.hero_id,
    won: (m.player_slot < 128) === !!m.radiant_win, // slots 0-127 are Radiant
    k: m.kills, d: m.deaths, a: m.assists,
    duration: m.duration,
    startTime: m.start_time,
  }));

  const topHeroes = (Array.isArray(heroes) ? heroes : [])
    .filter((h) => h.games > 0)
    .sort((a, b) => b.games - a.games)
    .slice(0, 5)
    .map((h) => ({ heroId: Number(h.hero_id), games: h.games, wins: h.win }));

  const pr = (prof && prof.profile) || {};
  return {
    accountId: String(accountId),
    profile: {
      name: pr.personaname || pr.name || `Player ${accountId}`,
      avatar: pr.avatarfull || pr.avatar || '',
      rankTier: prof.rank_tier || null,           // e.g. 53 = Legend 3, 80 = Immortal
      leaderboard: prof.leaderboard_rank || null,  // Immortal leaderboard position
      url: pr.profileurl || '',
    },
    wl: wl ? { win: wl.win, lose: wl.lose } : null,
    recent: recentMatches,
    topHeroes,
    fetchedAt: Date.now(),
  };
}

module.exports = { parseAccountId, fetchAccount, loadHeroes };
