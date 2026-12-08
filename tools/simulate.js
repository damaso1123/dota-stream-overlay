'use strict';
/**
 * simulate.js - pretends to be Dota 2. It POSTs fake Game State Integration payloads to the server,
 * so you can watch the overlay react (kills, multi-kills, death, Roshan, victory) without playing.
 *
 *   node tools/simulate.js [--port 3737] [--speed 5] [--lose]
 *
 * --speed = game seconds that pass per 400 ms tick (5 = about a 100 second demo match)
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const PORT = Number(opt('--port', 3737));
const SPEED = Number(opt('--speed', 5));
const LOSE = argv.includes('--lose');
const MATCH = String(8000000000 + Math.floor(Math.random() * 1e6));

let token;
for (const f of ['settings.demo.json', 'settings.json']) {
  try { token = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', f), 'utf8')).token; if (token) break; } catch {}
}

const send = (body) => new Promise((resolve) => {
  const data = JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port: PORT, path: '/gsi', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (r) => { r.resume(); r.on('end', resolve); });
  req.on('error', () => { console.log('Server not reachable on port ' + PORT); process.exit(1); });
  req.end(data);
});

// scripted match (times are CLOCK seconds)
const KILLS = [120, 200, 210, 222, 380, 395, 780, 786, 792, 801, 809, 1000]; // 200/210/222 = triple kill
const DEATHS = [300, 940];
const ROSH_KILL = 600, AEGIS_PICK = 610;
const BUILD = [[60, 'item_boots'], [240, 'item_blink'], [420, 'item_manta'], [700, 'item_black_king_bar'], [900, 'item_butterfly'], [1100, 'item_abyssal_blade']];
const END = 1260;

let clock = -90, state = 'DOTA_GAMERULES_STATE_HERO_SELECTION', tick = 0;
let kills = 0, deaths = 0, assists = 0, streak = 0, deadUntil = -1e9, roshAt = null;
const evQueue = [];

function build() {
  const t = Math.max(0, clock);
  const alive = clock >= deadUntil;
  const level = Math.min(25, 1 + Math.floor(t / 55));
  const items = {};
  const bought = BUILD.filter(([at]) => t >= at).map(([, n]) => n);
  for (let i = 0; i < 6; i++) items['slot' + i] = { name: bought[i] || 'empty', can_cast: true, cooldown: bought[i] === 'item_blink' && t % 40 < 7 ? 7 - (t % 40) : 0, passive: false };
  for (let i = 6; i < 9; i++) items['slot' + i] = { name: i === 6 && t > 200 ? 'item_tpscroll' : 'empty', charges: 2 };
  for (let i = 0; i < 6; i++) items['stash' + i] = { name: 'empty' };
  items.teleport0 = { name: t > 200 ? 'item_tpscroll' : 'empty', charges: 2 };
  items.neutral0 = { name: t > 420 ? 'item_mind_breaker' : 'empty' };

  const ab = [['juggernaut_blade_fury', 1], ['juggernaut_healing_ward', 1], ['juggernaut_blade_dance', 1], ['generic_hidden', 0], ['juggernaut_omni_slash', 1], ['special_bonus_unique_juggernaut', 0]];
  const abilities = {};
  ab.forEach(([name, lv], i) => abilities['ability' + i] = { name, level: lv ? Math.min(4, 1 + Math.floor(level / 5)) : 0, can_cast: true, passive: name.includes('dance'), ability_active: true, cooldown: name.includes('omni') && t % 90 < 30 ? 30 - (t % 90) : 0, ultimate: name.includes('omni') });

  const maxHp = 600 + level * 85, maxMp = 280 + level * 22;
  const hpPct = alive ? Math.max(20, 100 - ((t * 3) % 70)) : 0;
  const gold = Math.round(500 + (t * 7) % 2400);

  const raw = {
    provider: { name: 'Dota 2', appid: 570, version: 47, timestamp: Math.floor(Date.now() / 1000) },
    map: { name: 'start', matchid: MATCH, game_time: Math.round(clock + 90), clock_time: Math.round(clock), daytime: Math.floor(Math.abs(clock) / 300) % 2 === 0, nightstalker_night: false,
      radiant_score: 6 + Math.floor(t / 45), dire_score: 5 + Math.floor(t / 60), game_state: state, paused: false,
      win_team: state === 'DOTA_GAMERULES_STATE_POST_GAME' ? (LOSE ? 'dire' : 'radiant') : 'none', customgamename: '', ward_purchase_cooldown: 0 },
    player: { steamid: '76561198000000000', accountid: '123456789', name: 'DemoPlayer', activity: 'playing', kills, deaths, assists, last_hits: Math.round(t * 0.22), denies: Math.round(t * 0.012),
      kill_streak: streak, commands_issued: 0, team_name: 'radiant', player_slot: 0, team_slot: 0, gold, gpm: Math.round(380 + t * 0.2), xpm: Math.round(450 + t * 0.2),
      net_worth: Math.round(600 + t * 19), hero_damage: Math.round(t * 14), tower_damage: Math.round(t * 2.1), wards_placed: 2, runes_activated: Math.floor(t / 180), camps_stacked: 1 },
    abilities,
    items,
    events: evQueue.splice(0),
  };
  if (state !== 'DOTA_GAMERULES_STATE_HERO_SELECTION' && state !== 'DOTA_GAMERULES_STATE_WAIT_FOR_PLAYERS_TO_LOAD') {
    raw.hero = { id: 8, name: 'npc_dota_hero_juggernaut', level, xp: t * 5, alive, respawn_seconds: alive ? 0 : Math.ceil(deadUntil - clock), buyback_cost: 300 + level * 30,
      buyback_cooldown: 0, health: Math.round(maxHp * hpPct / 100), max_health: maxHp, health_percent: hpPct, mana: Math.round(maxMp * 0.7), max_mana: maxMp, mana_percent: 70,
      aghanims_scepter: t > 700, aghanims_shard: t > 400, stunned: t % 100 > 94, silenced: false, break: false, magicimmune: false };
  } else raw.hero = {};
  return raw;
}

const phases = [
  ['DOTA_GAMERULES_STATE_HERO_SELECTION', 5], ['DOTA_GAMERULES_STATE_STRATEGY_TIME', 3], ['DOTA_GAMERULES_STATE_PRE_GAME', 4],
];
(async () => {
  console.log(`Simulating match ${MATCH} -> http://127.0.0.1:${PORT}/gsi  (token ${token ? 'found' : 'none'})`);
  if (!token) { console.error('No auth token found. Start the server once (node server.js --demo) so data/settings.demo.json exists, then run this again.'); process.exit(1); }
  const auth = { auth: { token } };
  for (const [st, secs] of phases) {
    state = st;
    for (let i = 0; i < secs * 2; i++) { if (st.endsWith('PRE_GAME')) clock = -90 + (i / (secs * 2)) * 90; await send(Object.assign(build(), auth)); await new Promise((r) => setTimeout(r, 400)); }
  }
  state = 'DOTA_GAMERULES_STATE_GAME_IN_PROGRESS'; clock = 0;
  while (clock < END) {
    const prev = clock; clock += SPEED;
    for (const k of KILLS) if (prev < k && clock >= k) { kills++; streak++; }
    for (const d of DEATHS) if (prev < d && clock >= d) { deaths++; streak = 0; deadUntil = clock + 28; }
    if (prev < 90 && clock >= 90) assists++;
    if (prev < 500 && clock >= 500) assists += 2;
    if (prev < ROSH_KILL && clock >= ROSH_KILL) { evQueue.push({ game_time: Math.round(clock + 90), event_type: 'roshan_killed', team: 2, killer_player_id: 0 }); roshAt = clock; }
    if (prev < AEGIS_PICK && clock >= AEGIS_PICK) evQueue.push({ game_time: Math.round(clock + 90), event_type: 'aegis_picked_up', team: 2, player_id: 0 });
    await send(Object.assign(build(), auth));
    await new Promise((r) => setTimeout(r, 400));
  }
  state = 'DOTA_GAMERULES_STATE_POST_GAME';
  for (let i = 0; i < 40; i++) { await send(Object.assign(build(), auth)); await new Promise((r) => setTimeout(r, 400)); }
  console.log('Match over. (Server marks the game as disconnected after ~15s of silence.)');
})();
