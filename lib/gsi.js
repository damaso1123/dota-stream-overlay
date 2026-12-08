'use strict';
/**
 * gsi.js - everything about Dota 2 "Game State Integration" (GSI).
 *
 * How GSI works: while you play, the Dota client POSTs a big JSON blob to a URL
 * you chose in a .cfg file (about once a second). We do two jobs with it:
 *
 *   1. normalize(raw)   -> turn Dota's messy JSON into a small, clean "live" object
 *   2. Tracker.update() -> compare with the previous state to detect EVENTS
 *                          (kills, deaths, multi-kills, Roshan, match end)
 *
 * Tweak the numbers in CFG below when a patch changes them.
 */

const CFG = {
  MULTI_KILL_WINDOW: 18,          // seconds between kills to chain a double/triple/...
  // Roshan (patch 7.42): first respawn is 8:00 to 11:00; the base then drops 1:00 with every kill, down to 5:00.
  ROSH_BASE: 8 * 60,              // earliest respawn after the FIRST kill
  ROSH_STEP: 60,                  // base respawn shrinks by this much per extra kill
  ROSH_FLOOR: 5 * 60,             // base never goes below this
  ROSH_WINDOW: 3 * 60,            // random part on top of the base
  AEGIS_LIFETIME: 5 * 60,         // Aegis expires this long after pickup
  // Rune schedule in CLOCK seconds: first spawn + repeat interval. Verify against the current patch.
  RUNES: {
    bounty: { first: 0, every: 180 },
    power:  { first: 360, every: 120 },
    wisdom: { first: 420, every: 420 },
  },
};

const MULTI = { 2: 'DOUBLE KILL', 3: 'TRIPLE KILL', 4: 'ULTRA KILL', 5: 'RAMPAGE' };
const STREAK = {
  3: 'Killing Spree', 4: 'Dominating', 5: 'Mega Kill', 6: 'Unstoppable',
  7: 'Wicked Sick', 8: 'Monster Kill', 9: 'Godlike', 10: 'Beyond Godlike',
};

// Dota's internal game states -> our simple phases
const PHASES = {
  DOTA_GAMERULES_STATE_INIT: 'loading',
  DOTA_GAMERULES_STATE_WAIT_FOR_PLAYERS_TO_LOAD: 'loading',
  DOTA_GAMERULES_STATE_WAIT_FOR_MAP_TO_LOAD: 'loading',
  DOTA_GAMERULES_STATE_CUSTOM_GAME_SETUP: 'loading',
  DOTA_GAMERULES_STATE_HERO_SELECTION: 'draft',
  DOTA_GAMERULES_STATE_PLAYER_DRAFT: 'draft',
  DOTA_GAMERULES_STATE_STRATEGY_TIME: 'strategy',
  DOTA_GAMERULES_STATE_TEAM_SHOWCASE: 'strategy',
  DOTA_GAMERULES_STATE_PRE_GAME: 'pregame',
  DOTA_GAMERULES_STATE_GAME_IN_PROGRESS: 'playing',
  DOTA_GAMERULES_STATE_POST_GAME: 'postgame',
  DOTA_GAMERULES_STATE_DISCONNECT: 'postgame',
};

const num = (v, d = 0) => (typeof v === 'number' && isFinite(v) ? v : d);
const heroShort = (n) => String(n || '').replace(/^npc_dota_hero_/, '');

function pickItem(o) {
  if (!o || !o.name || o.name === 'empty') return null;
  return {
    name: o.name,
    short: o.name.replace(/^item_/, ''),
    cd: num(o.cooldown),
    charges: num(o.charges ?? o.item_charges),
    can: o.can_cast !== false,
  };
}

function pickAbilities(raw) {
  const out = [];
  for (let i = 0; i < 12; i++) {
    const a = raw && raw['ability' + i];
    if (!a || !a.name) continue;
    if (/hidden|attribute_bonus|special_bonus|^plus_/.test(a.name)) continue;
    out.push({
      name: a.name, lvl: num(a.level), cd: num(a.cooldown),
      can: a.can_cast !== false, passive: !!a.passive, ult: !!a.ultimate,
    });
  }
  return out.slice(0, 6);
}

/** raw GSI JSON -> clean live object. Every field is optional-chained: Dota changes things between patches. */
function normalize(raw) {
  const map = raw.map || {};
  const p = raw.player || {};
  const h = raw.hero || {};
  const it = raw.items || {};

  // Hero Demo / some lobbies report matchid "0", so a game_state is what really means "a game exists"
  if (!map.game_state) return { connected: true, mode: 'idle', phase: 'none' };

  // When you spectate / watch a replay, Dota nests players under team2/team3 instead.
  const mode = p.team2 || p.team3 ? 'spectating' : p.team_name ? 'playing' : 'idle';
  if (mode !== 'playing') return { connected: true, mode, phase: 'none', matchId: String(map.matchid || 'local') };

  const main = [], backpack = [];
  for (let i = 0; i < 6; i++) main.push(pickItem(it['slot' + i]));
  for (let i = 6; i < 9; i++) backpack.push(pickItem(it['slot' + i]));

  const status = [];
  if (h.stunned) status.push('STUNNED');
  if (h.silenced) status.push('SILENCED');
  if (h.hexed) status.push('HEXED');
  if (h.disarmed) status.push('DISARMED');
  if (h.break) status.push('BROKEN');
  if (h.magicimmune) status.push('BKB');
  if (h.smoked) status.push('SMOKED');

  return {
    connected: true,
    mode,
    phase: PHASES[map.game_state] || 'other',
    matchId: String(map.matchid || 'local'),
    clock: num(map.clock_time),
    gameTime: num(map.game_time),
    day: map.daytime !== false,
    nightStalker: !!map.nightstalker_night,
    paused: !!map.paused,
    radiantScore: num(map.radiant_score),
    direScore: num(map.dire_score),
    winTeam: map.win_team === 'radiant' || map.win_team === 'dire' ? map.win_team : null, // Dota sends "none" until the game ends
    roshState: map.roshan_state || null,
    roshEnd: typeof map.roshan_state_end_seconds === 'number' ? map.roshan_state_end_seconds : null,
    team: p.team_name,
    player: {
      accountId: String(p.accountid || ''), name: p.name || '', slot: num(p.player_slot, -1),
      kills: num(p.kills), deaths: num(p.deaths), assists: num(p.assists),
      lh: num(p.last_hits), dn: num(p.denies), killStreak: num(p.kill_streak),
      gold: num(p.gold), gpm: num(p.gpm), xpm: num(p.xpm), netWorth: num(p.net_worth),
      heroDamage: num(p.hero_damage), towerDamage: num(p.tower_damage),
      wardsPlaced: num(p.wards_placed), runes: num(p.runes_activated), stacks: num(p.camps_stacked),
    },
    hero: {
      id: num(h.id), name: h.name || '', short: heroShort(h.name), level: num(h.level, 1),
      alive: h.alive !== false, respawn: num(h.respawn_seconds),
      hp: num(h.health), maxHp: num(h.max_health), hpPct: num(h.health_percent),
      mp: num(h.mana), maxMp: num(h.max_mana), mpPct: num(h.mana_percent),
      buybackCost: num(h.buyback_cost), buybackCd: num(h.buyback_cooldown),
      scepter: !!h.aghanims_scepter, shard: !!h.aghanims_shard, status,
    },
    items: { main, backpack, neutral: pickItem(it.neutral0), tp: pickItem(it.teleport0) },
    abilities: pickAbilities(raw.abilities),
    events: Array.isArray(raw.events) ? raw.events : [],
  };
}

/** Seconds until the next spawn of a repeating rune. */
function nextRune(r, t) {
  if (t < r.first) return r.first - t;
  return r.first + (Math.floor((t - r.first) / r.every) + 1) * r.every - t;
}

/** Respawn window [earliest, latest] in seconds after Roshan's n-th kill in this match (7.42 rules). */
function roshWindow(deaths) {
  const lo = Math.max(CFG.ROSH_FLOOR, CFG.ROSH_BASE - CFG.ROSH_STEP * Math.max(0, deaths - 1));
  return [lo, lo + CFG.ROSH_WINDOW];
}
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** Roshan: prefer the game's own state; fall back to watching for the kill event. */
function roshStatus(live, killedAt, deaths) {
  const rem = (v) => (v >= 0 && v <= 700 ? v : v - live.gameTime); // end value = seconds left, or absolute game time
  if (live.roshState === 'alive') return { status: 'alive' };
  if (live.roshState === 'respawn_base' && live.roshEnd != null) {
    const e = Math.max(0, rem(live.roshEnd));
    return { status: 'dead', minLeft: e, maxLeft: e + CFG.ROSH_WINDOW };
  }
  if (live.roshState === 'respawn_variable' && live.roshEnd != null) {
    return { status: 'dead', minLeft: 0, maxLeft: Math.max(0, rem(live.roshEnd)) };
  }
  if (killedAt != null) {
    const el = live.gameTime - killedAt;
    const [lo, hi] = roshWindow(deaths);
    if (el < hi) return { status: 'dead', minLeft: Math.max(0, lo - el), maxLeft: hi - el };
  }
  return { status: 'alive' };
}

class Tracker {
  /** @param store {getLastCounted(), } - lets the server remember which match we already counted */
  constructor(store) {
    this.store = store;
    this.reset(null);
  }

  reset(matchId) {
    this.matchId = matchId;
    this.prev = null;
    this.chain = { n: 0, last: -1e9 };
    this.seen = new Set();
    this.roshKilledAt = null;
    this.roshDeaths = 0; // Roshan kills seen this match (each one shortens the next respawn)
    this.aegisAt = null;
  }

  /** Feed one normalized state. Returns the enriched live object + any alerts + (once) the match result. */
  update(live) {
    const out = { live, alerts: [], matchEnd: null };
    if (live.mode !== 'playing') { this.prev = null; return out; }
    if (live.matchId !== this.matchId) this.reset(live.matchId);

    const prev = this.prev;
    const first = !prev; // first payload of this match for us: don't fire alerts for old events

    // 1) events array (Roshan / Aegis)
    for (const ev of live.events) {
      const key = [ev.event_type, ev.game_time, ev.player_id, ev.team].join('|');
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      if (first) continue;
      if (ev.event_type === 'roshan_killed') {
        this.roshKilledAt = live.gameTime; // observation time: dodges any clock-offset doubts
        this.roshDeaths += 1;
        const [lo, hi] = roshWindow(this.roshDeaths);
        out.alerts.push({ kind: 'rosh', title: 'ROSHAN SLAIN', sub: `Respawn window ${mmss(lo)} - ${mmss(hi)}` });
      } else if (ev.event_type === 'aegis_picked_up') {
        this.aegisAt = live.gameTime;
        if (ev.player_id === live.player.slot) out.alerts.push({ kind: 'aegis', title: 'AEGIS CLAIMED', sub: 'Expires in 5:00' });
      }
    }

    // 2) kills / deaths by diffing counters
    if (prev && prev.phase === 'playing') {
      const dk = live.player.kills - prev.player.kills;
      if (dk > 0) {
        for (let i = 0; i < dk; i++) {
          this.chain.n = live.gameTime - this.chain.last <= CFG.MULTI_KILL_WINDOW ? this.chain.n + 1 : 1;
          this.chain.last = live.gameTime;
        }
        const multi = MULTI[Math.min(this.chain.n, 5)];
        const streak = STREAK[Math.min(live.player.killStreak, 10)];
        out.alerts.push({ kind: multi ? 'multi' : 'kill', title: multi || 'ENEMY SLAIN', sub: streak || '', n: this.chain.n });
      }
      if (live.player.deaths > prev.player.deaths) {
        out.alerts.push({ kind: 'death', title: 'YOU DIED', sub: `Buyback ${live.hero.buybackCost}g` });
      }
    }

    // 3) match end (counted once per match)
    if (live.phase === 'postgame' && live.winTeam && live.matchId !== '0' && live.matchId !== this.store.lastCounted()) {
      const won = live.winTeam === live.team;
      out.matchEnd = { won, matchId: live.matchId };
      out.alerts.push({ kind: won ? 'win' : 'loss', title: won ? 'VICTORY' : 'DEFEAT', sub: won ? 'GG, ancient destroyed' : 'GG, next one' });
    }

    // 4) derived timers the overlay can draw directly
    live.rosh = roshStatus(live, this.roshKilledAt, this.roshDeaths);
    const aegisLeft = this.aegisAt == null ? 0 : CFG.AEGIS_LIFETIME - (live.gameTime - this.aegisAt);
    live.aegisLeft = aegisLeft > 0 ? aegisLeft : 0;
    live.runes = {
      bounty: nextRune(CFG.RUNES.bounty, live.clock),
      power: nextRune(CFG.RUNES.power, live.clock),
      wisdom: nextRune(CFG.RUNES.wisdom, live.clock),
    };

    this.prev = live;
    return out;
  }
}

module.exports = { normalize, Tracker, CFG };
