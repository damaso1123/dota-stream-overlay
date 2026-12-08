'use strict';
/**
 * mock.js - a tiny fake OpenDota, used by `npm run demo` so you can see the whole overlay
 * working without playing a match or even having internet.
 */

const HEROES = [
  [1, 'antimage', 'Anti-Mage'], [2, 'axe', 'Axe'], [5, 'crystal_maiden', 'Crystal Maiden'],
  [8, 'juggernaut', 'Juggernaut'], [11, 'nevermind', 'Shadow Fiend'], [14, 'pudge', 'Pudge'],
  [35, 'sniper', 'Sniper'], [41, 'faceless_void', 'Faceless Void'], [44, 'phantom_assassin', 'Phantom Assassin'],
  [48, 'luna', 'Luna'],
];

function recent() {
  const now = Math.floor(Date.now() / 1000);
  const pattern = [1, 1, 0, 1, 0, 0, 1, 1, 1, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]; // 1 = win
  return pattern.map((w, i) => {
    const h = HEROES[(i * 3) % HEROES.length];
    return {
      match_id: 7000000000 + i, hero_id: h[0], player_slot: 0, radiant_win: !!w,
      kills: 4 + ((i * 7) % 12), deaths: 2 + ((i * 5) % 9), assists: 6 + ((i * 3) % 14),
      duration: 1800 + i * 61, start_time: now - (i + 1) * 3300,
    };
  });
}

function handle(pathname) {
  const p = pathname.replace(/^\/mock\/api/, '');
  if (p === '/constants/heroes') {
    const o = {};
    for (const [id, name, loc] of HEROES) o[id] = { id, name: 'npc_dota_hero_' + name, localized_name: loc };
    return o;
  }
  if (/\/wl$/.test(p)) return { win: 1243, lose: 1198 };
  if (/\/recentMatches$/.test(p)) return recent();
  if (/\/heroes$/.test(p)) {
    return [[8, 212, 118], [44, 160, 91], [1, 120, 63], [48, 88, 41], [11, 70, 33]]
      .map(([hero_id, games, win]) => ({ hero_id: String(hero_id), games, win }));
  }
  if (/\/players\/\d+$/.test(p)) {
    return { rank_tier: 53, leaderboard_rank: null, profile: { personaname: 'DemoPlayer', avatarfull: '', profileurl: '' } };
  }
  return null;
}

module.exports = { handle };
