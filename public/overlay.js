/* overlay.js - the page OBS / TikTok LIVE Studio loads.
 *
 * It does NOT talk to Dota. It just listens to the server over Server-Sent Events (/events),
 * receives a "snapshot" (live match + account + settings) and redraws the widgets that changed.
 *
 * URL options:  ?demo=game | idle | post   fake data so you can see it without playing
 *               ?edit=1                     drag widgets, mouse-wheel to resize (used by the panel)
 *               ?bg=1                       show a dark background instead of transparent
 */
(() => {
  const { WIDGETS, esc, fmtTime, fmtNum, pct, art, medal, rankName, pretty } = window.DO;

  const params = new URLSearchParams(location.search);
  const LAYOUT = location.pathname.endsWith('portrait') ? 'portrait' : 'landscape';
  const EDIT = params.has('edit');
  const DEMO = EDIT || params.has('demo');
  const DEMO_MODE = params.get('demo') || 'game';
  if (EDIT || params.has('bg')) document.body.classList.add('bg');
  if (EDIT) document.body.classList.add('edit');
  let SIZE = DO.designSize(...(LAYOUT === 'portrait' ? [1080, 1920] : [1920, 1080]));

  // ---------------- state ----------------
  let snap = { now: Date.now(), live: { mode: 'idle', phase: 'none' }, account: null, session: { wins: 0, losses: 0, results: [], streak: { type: '', n: 0 }, mmrDelta: null },
    mmr: null, lastMatch: null, settings: { theme: {}, widgets: {}, layout: {}, calibrate: false } };
  let recvAt = performance.now();
  let heroes = {};
  let dragging = false;
  let fitK = 1;
  const local = {};   // position overrides while dragging
  const els = {};     // widget id -> element
  const sigs = {};    // widget id -> last rendered html (skip redraw if same)

  // ---------------- demo data ----------------
  const DEMO_HEROES = { 1: { short: 'antimage', name: 'Anti-Mage' }, 2: { short: 'axe', name: 'Axe' }, 5: { short: 'crystal_maiden', name: 'Crystal Maiden' },
    8: { short: 'juggernaut', name: 'Juggernaut' }, 11: { short: 'nevermind', name: 'Shadow Fiend' }, 14: { short: 'pudge', name: 'Pudge' },
    35: { short: 'sniper', name: 'Sniper' }, 41: { short: 'faceless_void', name: 'Faceless Void' }, 44: { short: 'phantom_assassin', name: 'Phantom Assassin' }, 48: { short: 'luna', name: 'Luna' } };
  const it = (n, extra) => Object.assign({ name: 'item_' + n, short: n, cd: 0, charges: 0, can: true }, extra);
  const DEMO_LIVE = {
    connected: true, mode: 'playing', phase: 'playing', matchId: 'demo', clock: 1394, gameTime: 1484, day: true, paused: false,
    radiantScore: 24, direScore: 19, team: 'radiant', winTeam: null,
    player: { name: 'DemoPlayer', kills: 11, deaths: 3, assists: 9, lh: 287, dn: 14, killStreak: 4, gold: 2140, gpm: 642, xpm: 701, netWorth: 21480, heroDamage: 18420, towerDamage: 3120 },
    hero: { id: 8, short: 'juggernaut', name: 'npc_dota_hero_juggernaut', level: 19, alive: true, respawn: 0, hp: 1780, maxHp: 2410, hpPct: 74, mp: 390, maxMp: 520, mpPct: 75,
      buybackCost: 1890, buybackCd: 0, scepter: true, shard: true, status: [] },
    items: { main: [it('blink', { cd: 7 }), it('black_king_bar', { cd: 0 }), it('manta'), it('butterfly'), it('abyssal_blade'), it('travel_boots')], backpack: [it('tpscroll', { charges: 2 }), null, null], neutral: it('mind_breaker'), tp: it('tpscroll', { charges: 2 }) },
    abilities: [{ name: 'juggernaut_blade_fury', lvl: 4, cd: 0, ult: false }, { name: 'juggernaut_healing_ward', lvl: 4, cd: 18, ult: false }, { name: 'juggernaut_blade_dance', lvl: 4, cd: 0, ult: false, passive: true }, { name: 'juggernaut_omni_slash', lvl: 3, cd: 52, ult: true }],
    rosh: { status: 'dead', minLeft: 214, maxLeft: 394 }, aegisLeft: 187, runes: { bounty: 62, power: 14, wisdom: 301 },
  };
  const DEMO_RECENT = [1, 1, 0, 1, 0, 0, 1, 1, 1, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1].map((w, i) => ({
    heroId: [8, 44, 1, 48, 11, 35, 14, 2, 41, 5][(i * 3) % 10], won: !!w, k: 4 + ((i * 7) % 12), d: 2 + ((i * 5) % 9), a: 6 + ((i * 3) % 14), duration: 2100 }));
  const DEMO_ACCOUNT = { accountId: '0', profile: { name: 'DemoPlayer', avatar: '', rankTier: 53, leaderboard: null },
    wl: { win: 1243, lose: 1198 }, recent: DEMO_RECENT,
    topHeroes: [[8, 212, 118], [44, 160, 91], [1, 120, 63], [48, 88, 41], [11, 70, 33]].map(([heroId, games, wins]) => ({ heroId, games, wins })) };
  const DEMO_SESSION = { wins: 3, losses: 1, results: ['L', 'W', 'W', 'W'], streak: { type: 'W', n: 3 }, mmrDelta: 50 };
  const DEMO_MATCH = { won: true, hero: { short: 'juggernaut', name: 'Juggernaut' }, k: 14, d: 4, a: 11, lh: 412, dn: 21, gpm: 688, xpm: 745, netWorth: 27650, heroDamage: 31200, towerDamage: 5800, duration: 2214 };

  // ---------------- context handed to every widget ----------------
  function ctx() {
    const now = snap.now + (performance.now() - recvAt);
    let live = snap.live || { mode: 'idle', phase: 'none' };
    let account = snap.account, session = snap.session, mmr = snap.mmr, lastMatch = snap.lastMatch;
    if (DEMO) {
      live = DEMO_MODE === 'idle' ? { connected: false, mode: 'idle', phase: 'none' } : DEMO_LIVE;
      account = account || DEMO_ACCOUNT;
      if (!session.wins && !session.losses) session = DEMO_SESSION;
      if (mmr == null) mmr = 4210;
      if (EDIT || DEMO_MODE === 'post') lastMatch = Object.assign({}, DEMO_MATCH, { endedAt: now - 1000 });
    }
    const post = lastMatch && now - lastMatch.endedAt < 45000 ? lastMatch : null;
    return { live, account, session, mmr, post, now, heroes: Object.keys(heroes).length ? heroes : DEMO_HEROES };
  }
  const H = (c, id) => c.heroes[id] || { short: '', name: '' };

  // ---------------- widget renderers: (ctx) -> html string ----------------
  const R = {};

  R.profile = (c) => {
    const a = c.account, p = a && a.profile;
    const name = p ? p.name : (c.live.player && c.live.player.name) || 'Connect your account';
    const av = p && p.avatar ? `<img src="${esc(p.avatar)}" alt="">` : esc((name[0] || '?').toUpperCase());
    const left = c.mmr != null ? `<b>${fmtNum(c.mmr)}</b> MMR`
      : a && a.wl ? `<b class="good">${fmtNum(a.wl.win)}</b> W &nbsp;<b class="bad">${fmtNum(a.wl.lose)}</b> L` : '<span>Open the control panel</span>';
    return `<div class="profile"><div class="avatar">${av}</div>
      <div class="grow"><div class="pf-name ell">${esc(name)}</div><div class="pf-sub"><span>${left}</span><span>${esc(rankName(p && p.rankTier, p && p.leaderboard))}</span></div></div>
      ${medal(p && p.rankTier, p && p.leaderboard, 66)}</div>`;
  };

  R.session = (c) => {
    const s = c.session, total = s.wins + s.losses;
    const streak = s.streak && s.streak.n >= 2 ? `<span class="tag ${s.streak.type === 'W' ? 'ok' : 'bad'}">${s.streak.type}${s.streak.n}</span>` : '';
    const d = s.mmrDelta;
    const mmr = d != null ? `<span class="${d >= 0 ? 'good' : 'bad'}">${d >= 0 ? '+' : ''}${d} MMR</span>` : '';
    const pips = (s.results || []).map((r) => `<i class="pip ${r}"></i>`).join('');
    return `<div class="ses"><div class="rec"><small>SESSION</small><span class="good">${s.wins}</span><span class="muted">-</span><span class="bad">${s.losses}</span>${streak}</div>
      <div class="meta"><div class="pips">${pips}</div><span>${total ? pct(s.wins, total) + '% WR' : 'No games yet'}</span>${mmr}</div></div>`;
  };

  R.form = (c, def, pos) => {
    const a = c.account;
    if (!a) return `<div class="lbl">Recent matches</div><div class="muted" style="margin-top:6px">Connect your account in the control panel.</div>`;
    if (!a.recent.length) return `<div class="lbl">Recent matches</div><div class="muted" style="margin-top:6px;font-size:15px">No public match history. In Dota 2: Settings > Options > Social > Expose Public Match Data.</div>`;
    const n = pos.w > 600 ? 10 : 7;
    const list = a.recent.slice(0, n);
    const w20 = a.recent.filter((m) => m.won).length;
    const tiles = list.map((m) => `<div class="tile ${m.won ? 'W' : 'L'}">${art('hero', H(c, m.heroId).short, H(c, m.heroId).name)}<div class="kda">${m.k}/${m.d}/${m.a}</div></div>`).join('');
    return `<div class="form-head"><span class="lbl">Recent matches</span><span class="wr">Last ${a.recent.length}: <b class="good">${w20}W</b> <b class="bad">${a.recent.length - w20}L</b> (${pct(w20, a.recent.length)}%)</span></div><div class="tiles">${tiles}</div>`;
  };

  R.topheroes = (c, def, pos) => {
    const a = c.account;
    if (!a || !a.topHeroes.length) return `<div class="lbl">Top heroes (30 days)</div><div class="muted" style="margin-top:6px;font-size:15px">No hero data yet.</div>`;
    const max = a.topHeroes[0].games;
    const rows = a.topHeroes.slice(0, pos.w > 600 ? 5 : 4).map((h) => {
      const hh = H(c, h.heroId), wr = pct(h.wins, h.games);
      return `<div class="t">${art('hero', hh.short, hh.name)}<div class="nm ell">${esc(hh.name || pretty(hh.short) || '#' + h.heroId)}</div><div class="bar"><i style="width:${pct(h.games, max)}%"></i></div><div class="num">${h.games} games · <b class="${wr >= 50 ? 'good' : 'bad'}">${wr}%</b></div></div>`;
    }).join('');
    return `<div class="lbl">Top heroes (30 days)</div><div class="top ${pos.w > 600 ? '' : 'compact'}">${rows}</div>`;
  };

  R.clock = (c) => {
    const L = c.live;
    return `<div class="clock"><div class="sc r ${L.team === 'radiant' ? 'me' : ''}">${L.radiantScore}</div>
      <div class="tm">${L.paused ? '<span class="pause">PAUSED</span>' : ''}${fmtTime(L.clock)}<span class="dn">${L.day ? 'DAY' : 'NIGHT'}</span></div>
      <div class="sc d ${L.team === 'dire' ? 'me' : ''}">${L.direScore}</div></div>`;
  };

  R.timers = (c, def, pos) => {
    const L = c.live, r = L.rosh || { status: 'alive' };
    const rosh = r.status === 'dead'
      ? `<div class="chip rosh dead"><div class="k">ROSH RESPAWN</div><div class="v">${r.minLeft > 0 ? fmtTime(r.minLeft) : 'NOW'} - ${fmtTime(r.maxLeft)}</div></div>`
      : `<div class="chip rosh"><div class="k">ROSHAN</div><div class="v good">ALIVE</div></div>`;
    const aegis = L.aegisLeft > 0 ? `<div class="chip soon"><div class="k">AEGIS</div><div class="v warn">${fmtTime(L.aegisLeft)}</div></div>` : '';
    const rune = (k, t) => `<div class="chip ${t <= 15 ? 'soon' : ''}"><div class="k">${k}</div><div class="v">${fmtTime(t)}</div></div>`;
    const rn = L.runes || {};
    return `<div class="timers ${pos.w > 600 ? 'wide' : ''}">${rosh}${aegis}${rune('BOUNTY', rn.bounty || 0)}${rune('POWER', rn.power || 0)}${rune('WISDOM', rn.wisdom || 0)}</div>`;
  };

  R.hero = (c) => {
    const L = c.live, h = L.hero;
    if (!h || !h.short) return `<div class="muted" style="font-size:20px;padding:8px 0">Waiting for hero pick...</div>`;
    const name = (c.heroes[h.id] && c.heroes[h.id].name) || pretty(h.short);
    const gold = L.player.gold;
    let bb;
    if (h.buybackCd > 0) bb = `<span class="tag bad">BUYBACK ${fmtTime(h.buybackCd)}</span>`;
    else if (gold >= h.buybackCost) bb = `<span class="tag ok">BUYBACK READY</span>`;
    else bb = `<span class="tag warn">BUYBACK -${fmtNum(h.buybackCost - gold)}g</span>`;
    const status = (h.status || []).map((s) => `<span class="tag warn">${s}</span>`).join('');
    return `<div class="hero ${h.alive ? '' : 'dead'}">
      <div class="art-wrap">${art('hero', h.short, name)}<div class="lv">${h.level}</div>${h.alive ? '' : `<div class="respawn">${fmtTime(h.respawn)}</div>`}</div>
      <div class="grow"><div class="nm"><span class="ell">${esc(name)}</span>${h.scepter ? '<span class="gem">AGHS</span>' : ''}${h.shard ? '<span class="gem shard">SHARD</span>' : ''}</div>
        <div class="bars"><div class="bar2 hp ${h.hpPct < 30 ? 'low' : ''}"><i style="width:${h.hpPct}%"></i><span>${fmtNum(h.hp)} / ${fmtNum(h.maxHp)}</span></div>
        <div class="bar2 mp"><i style="width:${h.mpPct}%"></i><span>${fmtNum(h.mp)} / ${fmtNum(h.maxMp)}</span></div></div>
        <div class="meta">${bb}${status}</div></div></div>`;
  };

  R.stats = (c, def, pos) => {
    const p = c.live.player, wide = pos.w > 600;
    const cell = (k, v, cls) => `<div class="stat ${cls || ''}"><div class="k">${k}</div><div class="v">${v}</div></div>`;
    return `<div class="stats ${wide ? '' : 'cols4'}">
      ${cell('K / D / A', `${p.kills}<small>/</small>${p.deaths}<small>/</small>${p.assists}`, 'kda')}
      ${cell('LH / DN', `${p.lh}<small>/${p.dn}</small>`)}
      ${cell('GPM / XPM', `${p.gpm}<small>/${p.xpm}</small>`)}
      ${cell('NET WORTH', fmtNum(p.netWorth))}
      ${wide ? cell('HERO DMG', fmtNum(p.heroDamage)) : ''}</div>`;
  };

  const slot = (i, cls) => i
    ? `<div class="slot ${cls || ''}">${art('item', i.short, i.short)}${i.cd > 0 ? `<div class="cd">${Math.ceil(i.cd)}</div>` : ''}${i.charges > 0 ? `<div class="ch">${i.charges}</div>` : ''}</div>`
    : `<div class="slot empty ${cls || ''}"></div>`;
  R.items = (c, def, pos) => {
    const I = c.live.items;
    if (pos.w > 600) { // wide: everything in one row
      const bps = I.backpack.map((i) => slot(i, 'bpslot')).join('');
      return `<div class="items wide">${I.main.map((i) => slot(i)).join('')}${slot(I.neutral, 'neutral')}${bps}${slot(I.tp, 'bpslot')}</div>`;
    }
    const bp = I.backpack.some(Boolean) || I.tp;
    return `<div class="items">${I.main.map((i) => slot(i)).join('')}${slot(I.neutral, 'neutral')}</div>
      ${bp ? `<div class="bp">${I.backpack.map((i) => slot(i)).join('')}${slot(I.tp, 'tp')}</div>` : ''}`;
  };

  R.abilities = (c) => {
    const A = c.live.abilities;
    if (!A || !A.length) return null;
    return `<div class="abil">${A.map((a) => `<div class="ab ${a.ult ? 'ult' : ''} ${a.lvl ? '' : 'nolvl'}">${art('ability', a.name, a.name.split('_').slice(-2).join('_'))}${a.cd > 0 ? `<div class="cd">${Math.ceil(a.cd)}</div>` : ''}<div class="pips2">${'<i></i>'.repeat(a.lvl)}</div></div>`).join('')}</div>`;
  };

  R.postgame = (c) => {
    const m = c.post;
    if (!m) return null;
    const cell = (k, v) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`;
    const s = c.session;
    return `<div class="post">${art('hero', m.hero.short, m.hero.name)}<div class="grow">
      <div class="res ${m.won ? 'W' : 'L'}">${m.won ? 'VICTORY' : 'DEFEAT'}</div>
      <div class="grid">${cell('K / D / A', `${m.k}<small>/</small>${m.d}<small>/</small>${m.a}`)}${cell('LH / DN', `${m.lh}<small>/${m.dn}</small>`)}${cell('GPM / XPM', `${m.gpm}<small>/${m.xpm}</small>`)}${cell('NET WORTH', fmtNum(m.netWorth))}</div>
      <div class="sub">${esc(m.hero.name || '')} · ${fmtTime(m.duration)} · Session <b class="good">${s.wins}</b>-<b class="bad">${s.losses}</b></div></div></div>`;
  };

  R.minimap = () => '<span>MAP</span>';
  R.draft = () => '<span>PICKS HIDDEN</span>';

  // ---------------- layout / visibility ----------------
  // Positions come from DO.arrange() (auto layout around your game capture box).
  // If you drag a widget yourself, "auto" switches off and your positions are used on top of the auto layout.
  const stage = document.getElementById('stage');
  const guides = document.getElementById('guides');
  let G = null; // { sc, arranged }  recomputed every placeAll()

  for (const def of WIDGETS) {
    const el = document.createElement('div');
    el.className = 'w' + (def.id === 'alerts' ? ' bare' : '') + (def.blocker ? ' block' : '');
    el.id = 'w-' + def.id;
    el.dataset.id = def.id;
    stage.insertBefore(el, guides);
    els[def.id] = el;
  }
  // dashed boxes that show where your game capture (and optional minimap close-up) should go
  const mkBox = (cls, label) => {
    const b = document.createElement('div');
    b.className = 'gamebox ' + cls; b.innerHTML = `<b>${label}</b><small></small><i class="rz"></i>`;
    stage.insertBefore(b, els[WIDGETS[0].id]);
    return b;
  };
  const gbox = mkBox('game', 'GAME CAPTURE'), mbox = mkBox('map', 'MINIMAP CLOSE-UP');

  const cfgOf = (def) => ((snap.settings.widgets || {})[LAYOUT] || {})[def.id] || {};
  const isOn = (def) => { const c = cfgOf(def); return c.on != null ? c.on : def.on[LAYOUT]; };

  function geometry() {
    const sc = DO.screenOf(snap.settings.screen, LAYOUT, local);
    SIZE = DO.designSize(sc.w, sc.h);
    const enabled = (id) => isOn(WIDGETS.find((w) => w.id === id));
    G = { sc, arranged: DO.arrange(LAYOUT, SIZE.w, SIZE.h, sc, enabled) };
  }
  const posOf = (def) => {
    if (!G) geometry();
    const manual = G.sc.auto === false ? ((snap.settings.layout || {})[LAYOUT] || {})[def.id] : null;
    return Object.assign({ x: 0, y: 0, w: def.pos[LAYOUT].w, s: 1 }, G.arranged[def.id], manual, local[def.id]);
  };

  function placeAll() {
    geometry();
    stage.style.width = SIZE.w + 'px'; stage.style.height = SIZE.h + 'px'; fit();
    for (const def of WIDGETS) {
      const el = els[def.id], p = posOf(def);
      el.style.width = (def.blocker ? def.blocker.w : p.w) + 'px';
      if (def.blocker) el.style.height = def.blocker.h + 'px';
      el.style.transform = `translate(${p.x}px, ${p.y}px) scale(${p.s || 1})`;
    }
    const f = G.sc.w / SIZE.w, put = (b, r, txt) => {
      b.style.cssText = `left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px`;
      b.querySelector('small').textContent = `${Math.round(r.w * f)} x ${Math.round(r.h * f)} px` + (txt || '');
    };
    put(gbox, G.sc.game, G.sc.game.zoom > 1.01 ? `  ·  ${G.sc.game.zoom.toFixed(1)}x zoom` : '');
    put(mbox, G.sc.mapView);
    mbox.dataset.on = G.sc.mapView.on ? '1' : '';
  }

  function shouldShow(def, c) {
    if (!isOn(def)) return false;
    if (EDIT) return true;
    const cfg = cfgOf(def), L = c.live, mode = cfg.mode || def.mode;
    const playing = L.mode === 'playing';
    const inGame = playing && ['pregame', 'playing'].includes(L.phase);
    switch (mode) {
      case 'always': return true;
      case 'game': return inGame;
      case 'idle': return !inGame;
      case 'post': return !!c.post;
      case 'mini': return playing && ['pregame', 'playing'].includes(L.phase);
      case 'draft': return playing && ['loading', 'draft', 'strategy'].includes(L.phase);
    }
    return true;
  }

  function render() {
    const c = ctx();
    for (const def of WIDGETS) {
      const el = els[def.id];
      const show = shouldShow(def, c);
      el.style.display = show ? '' : 'none';
      if (!show || def.id === 'alerts') continue;
      const html = R[def.id](c, def, posOf(def));
      if (html == null) { el.style.display = 'none'; continue; }
      if (sigs[def.id] !== html) { el.innerHTML = html; sigs[def.id] = html; }
    }
    if (EDIT && !els.alerts.firstChild) {
      els.alerts.innerHTML = '<div class="toast multi"><div class="tt">DOUBLE KILL</div><div class="ss">Killing Spree</div></div>';
    }
  }

  function applyTheme() {
    const t = (snap.settings && snap.settings.theme) || {};
    const r = document.documentElement.style;
    if (t.accent) r.setProperty('--accent', t.accent);
    if (t.accent2) r.setProperty('--accent2', t.accent2);
    if (t.opacity != null) r.setProperty('--op', t.opacity);
  }

  // setup guides drawn on your real stream (turn on with "Show guides on stream" in the panel)
  function drawGuides() {
    const on = EDIT || params.has('calibrate') || (snap.settings && snap.settings.calibrate);
    document.body.classList.toggle('cal', !!on);
    guides.innerHTML = '';
    if (!on) return;
    const z = DO.safeZone(SIZE.w, SIZE.h, LAYOUT);
    const box = (x, y, w, h, label) => `<div class="safe" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px">${label || ''}</div>`;
    if (LAYOUT === 'portrait') {
      guides.innerHTML = box(0, 0, SIZE.w, z.top, 'TIKTOK TOP BAR') + box(0, SIZE.h - z.bottom, SIZE.w, z.bottom, 'TIKTOK CHAT + GIFTS')
        + box(0, z.top, z.left, SIZE.h - z.top - z.bottom) + box(SIZE.w - z.right, z.top, z.right, SIZE.h - z.top - z.bottom, 'BUTTONS');
    } else {
      guides.innerHTML = box(0, 0, SIZE.w, z.top) + box(0, SIZE.h - z.bottom, SIZE.w, z.bottom) + box(0, z.top, z.left, SIZE.h - z.top - z.bottom) + box(SIZE.w - z.right, z.top, z.right, SIZE.h - z.top - z.bottom);
    }
  }

  function fit() {
    fitK = Math.min(innerWidth / SIZE.w, innerHeight / SIZE.h);
    stage.style.transform = `translate(-50%, -50%) scale(${fitK})`;
  }
  addEventListener('resize', fit);

  // ---------------- alerts ----------------
  function toast(a) {
    if (EDIT) return;
    const host = els.alerts;
    if (a.kind === 'kill' || a.kind === 'multi') { // a new kill replaces the previous kill banner instead of stacking
      for (const old of [...host.querySelectorAll('.toast.kill, .toast.multi')]) old.remove();
    }
    const t = document.createElement('div');
    t.className = 'toast ' + (a.kind || 'custom');
    t.innerHTML = `<div class="tt">${esc(a.title)}</div>${a.sub ? `<div class="ss">${esc(a.sub)}</div>` : ''}`;
    host.appendChild(t);
    while (host.children.length > 3) host.firstChild.remove();
    const life = ['multi', 'win', 'loss', 'rosh'].includes(a.kind) ? 4800 : 3400;
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 420); }, life);
  }

  // ---------------- edit mode: drag + wheel resize, saved through the server ----------------
  const patchScreen = (obj) => DO.api.post('/api/settings', { screen: { [LAYOUT]: obj } });
  const release = (key) => setTimeout(() => { delete local[key]; dragging = false; }, 450);

  function widgetDrag(def) {
    const el = els[def.id];
    const save = () => {
      const p = posOf(def);
      DO.api.post('/api/settings', { screen: { [LAYOUT]: { auto: false } },
        layout: { [LAYOUT]: { [def.id]: { x: Math.round(p.x), y: Math.round(p.y), w: Math.round(p.w), s: +(p.s || 1).toFixed(2) } } } });
    };
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault(); el.setPointerCapture(e.pointerId); dragging = true;
      const p0 = posOf(def), sx = e.clientX, sy = e.clientY;
      const move = (m) => { local[def.id] = Object.assign({}, p0, { x: p0.x + (m.clientX - sx) / fitK, y: p0.y + (m.clientY - sy) / fitK }); placeAll(); };
      const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); save(); release(def.id); };
      el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
    });
    let t;
    el.addEventListener('wheel', (e) => {
      e.preventDefault(); dragging = true;
      const p = posOf(def), s = Math.max(.4, Math.min(2.5, (p.s || 1) * (e.deltaY < 0 ? 1.05 : .95)));
      local[def.id] = Object.assign({}, p, { s }); placeAll();
      clearTimeout(t); t = setTimeout(() => { save(); release(def.id); }, 250);
    }, { passive: false });
  }

  /** Game-capture / minimap boxes: drag to move, drag the corner to resize. Snaps to canvas edges. */
  function boxDrag(el, key) {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault(); el.setPointerCapture(e.pointerId); dragging = true;
      const resize = !!e.target.closest('.rz'), r0 = Object.assign({}, G.sc[key]), sx = e.clientX, sy = e.clientY;
      const snap1 = (v, targets) => { for (const t of targets) if (Math.abs(v - t) < 14) return t; return v; };
      const move = (m) => {
        const dx = (m.clientX - sx) / fitK, dy = (m.clientY - sy) / fitK, r = Object.assign({}, r0);
        if (resize) { r.w = Math.max(120, Math.round(snap1(r0.w + dx + r0.x, [SIZE.w]) - r0.x)); r.h = Math.max(80, Math.round(r0.h + dy)); }
        else { r.x = Math.round(snap1(r0.x + dx, [0])); r.y = Math.round(r0.y + dy); if (Math.abs(r.x + r.w - SIZE.w) < 14) r.x = SIZE.w - r.w; }
        if (key === 'game') r.zoom = Math.max(r0.zoom || 1, DO.minZoom(r, G.sc.src));
        local[key] = r; placeAll();
      };
      const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); if (local[key]) patchScreen({ [key]: local[key] }); release(key); };
      el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
    });
  }
  if (EDIT) { WIDGETS.forEach(widgetDrag); boxDrag(gbox, 'game'); boxDrag(mbox, 'mapView'); }

  // ---------------- talk to the server ----------------
  function loadHeroes() { fetch('/api/heroes').then((r) => r.json()).then((h) => { heroes = h; render(); }).catch(() => {}); }
  function connect() {
    const es = new EventSource('/events');
    es.onmessage = (e) => {
      const hadAccount = !!snap.account;
      snap = JSON.parse(e.data); recvAt = performance.now();
      if (!Object.keys(heroes).length || (!hadAccount && snap.account)) loadHeroes();
      applyTheme(); if (!dragging) placeAll(); drawGuides(); render();
    };
    es.addEventListener('alert', (e) => toast(JSON.parse(e.data)));
  }

  placeAll(); applyTheme(); drawGuides(); render(); loadHeroes();
  connect();
  setInterval(render, 500); // keeps countdowns + the 45s post-game window ticking between pushes
  window.__overlay = { toast, render };
})();
