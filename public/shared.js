/* shared.js - used by BOTH the overlay and the control panel.
 * It holds the widget registry (the single source of truth for what widgets exist, where they
 * start, and when they show) plus small helpers for time, hero art and rank medals. */
(function () {
  const CDN = 'https://cdn.cloudflare.steamstatic.com/apps/dota2/images/dota_react';

  const SIZES = { landscape: { w: 1920, h: 1080 }, portrait: { w: 1080, h: 1920 } };

  /* mode = when the widget shows:  always | game (in a match) | idle (not in a match) | post (after a match ends)
   *        mini (minimap blocker: pregame + playing) | draft (hero pick blocker: picking phase)
   * pos  = starting x, y, width in canvas pixels per layout. The user drags them in the panel. */
  const WIDGETS = [
    { id: 'profile',   label: 'Profile + rank',        mode: 'always', hint: 'Avatar, name, rank medal, MMR',
      on: { landscape: true, portrait: true },
      pos: { landscape: { x: 24, y: 24, w: 440 }, portrait: { x: 40, y: 160, w: 500 } } },
    { id: 'session',   label: 'Session W/L',           mode: 'always', hint: 'Wins/losses this stream, streak, MMR change',
      on: { landscape: true, portrait: true },
      pos: { landscape: { x: 24, y: 138, w: 440 }, portrait: { x: 552, y: 160, w: 348 } } },
    { id: 'form',      label: 'Recent matches',        mode: 'idle',   hint: 'Last matches with hero and KDA',
      on: { landscape: true, portrait: true },
      pos: { landscape: { x: 24, y: 244, w: 440 }, portrait: { x: 40, y: 282, w: 860 } } },
    { id: 'topheroes', label: 'Top heroes (30 days)',  mode: 'idle',   hint: 'Most played heroes and win rate',
      on: { landscape: true, portrait: true },
      pos: { landscape: { x: 24, y: 390, w: 440 }, portrait: { x: 40, y: 900, w: 860 } } },
    { id: 'clock',     label: 'Score + game clock',    mode: 'game',   hint: 'Radiant vs Dire score, time, day/night, pause',
      on: { landscape: false, portrait: true },
      pos: { landscape: { x: 760, y: 24, w: 400 }, portrait: { x: 40, y: 890, w: 860 } } },
    { id: 'timers',    label: 'Roshan, Aegis, runes',  mode: 'game',   hint: 'Rosh respawn window, Aegis expiry, next runes',
      on: { landscape: true, portrait: true },
      pos: { landscape: { x: 1456, y: 24, w: 440 }, portrait: { x: 40, y: 956, w: 860 } } },
    { id: 'hero',      label: 'Hero card',             mode: 'game',   hint: 'HP/mana, respawn, buyback, Aghs, status effects',
      on: { landscape: true, portrait: true },
      pos: { landscape: { x: 1456, y: 174, w: 440 }, portrait: { x: 40, y: 1028, w: 860 } } },
    { id: 'stats',     label: 'KDA + economy',         mode: 'game',   hint: 'K/D/A, last hits, GPM/XPM, net worth, damage',
      on: { landscape: true, portrait: true },
      pos: { landscape: { x: 1456, y: 316, w: 440 }, portrait: { x: 40, y: 1150, w: 860 } } },
    { id: 'items',     label: 'Items',                 mode: 'game',   hint: '6 slots, backpack, neutral item, cooldowns',
      on: { landscape: true, portrait: true },
      pos: { landscape: { x: 1456, y: 408, w: 440 }, portrait: { x: 40, y: 1232, w: 860 } } },
    { id: 'abilities', label: 'Abilities',             mode: 'game',   hint: 'Ability levels and cooldowns (portrait crops hide the game HUD)',
      on: { landscape: false, portrait: true },
      pos: { landscape: { x: 1456, y: 540, w: 440 }, portrait: { x: 40, y: 1316, w: 860 } } },
    { id: 'alerts',    label: 'Kill / event alerts',   mode: 'always', hint: 'Multi-kills, streaks, deaths, Roshan, win/loss, webhook alerts',
      on: { landscape: true, portrait: true },
      pos: { landscape: { x: 560, y: 150, w: 800 }, portrait: { x: 40, y: 420, w: 860 } } },
    { id: 'postgame',  label: 'Post-game card',        mode: 'post',   hint: 'Result + stats for 45 seconds after the match',
      on: { landscape: true, portrait: true },
      pos: { landscape: { x: 560, y: 300, w: 800 }, portrait: { x: 40, y: 430, w: 860 } } },
    { id: 'minimap',   label: 'Minimap blocker',       mode: 'mini',   hint: 'Solid box over your minimap (anti stream-snipe)', blocker: { w: 300, h: 290 },
      on: { landscape: false, portrait: false },
      pos: { landscape: { x: 0, y: 790, w: 300 }, portrait: { x: 40, y: 560, w: 300 } } },
    { id: 'draft',     label: 'Hero pick blocker',     mode: 'draft',  hint: 'Covers the pick screen while drafting', blocker: { w: 1920, h: 150 },
      on: { landscape: false, portrait: false },
      pos: { landscape: { x: 0, y: 0, w: 1920 }, portrait: { x: 0, y: 400, w: 1080 } } },
  ];

  const MODES = ['always', 'game', 'idle', 'post'];

  const RANKS = ['Herald', 'Guardian', 'Crusader', 'Archon', 'Legend', 'Ancient', 'Divine', 'Immortal'];
  const MEDAL_COLORS = ['#9a8a78', '#79b36e', '#4fa3d9', '#8e7be0', '#e2b13c', '#47c9c0', '#6c8bff', '#ff6a5a'];

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /** 754 -> "12:34". Negative (pre-horn) clocks get a minus sign. */
  function fmtTime(sec) {
    sec = Math.round(sec);
    const neg = sec < 0; sec = Math.abs(sec);
    return (neg ? '-' : '') + Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  }
  const fmtNum = (n) => (n >= 10000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ','));
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

  const initials = (s) => String(s).split(/[_\s]+/).filter(Boolean).map((w) => w[0]).join('').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 3).toUpperCase(); // letters/digits only: it ends up inside a style attribute
  // A missing picture removes itself so the text fallback underneath shows (done here, not with an inline
  // onerror="...", because the page's Content-Security-Policy forbids inline scripts).
  document.addEventListener('error', (e) => { if (e.target && e.target.tagName === 'IMG') e.target.remove(); }, true);
  const pretty = (s) => String(s).split('_').map((w) => w[0] ? w[0].toUpperCase() + w.slice(1) : '').join(' ');

  /** Image with a text fallback underneath (so offline / missing art still looks intentional). */
  function art(kind, short, label) {
    const folder = { hero: 'heroes', item: 'items', ability: 'abilities' }[kind];
    const src = `${CDN}/${folder}/${encodeURIComponent(short)}.png`;
    const img = short ? `<img src="${src}" alt="" loading="lazy">` : '';
    return `<span class="art art-${kind}" style="--i:'${esc(initials(label || short || '?'))}'">${img}</span>`;
  }

  /** Original rank medal drawn as SVG (so we do not hotlink or copy Valve's artwork). */
  function medal(tier, leaderboard, size) {
    size = size || 64;
    if (!tier) return `<svg class="medal" width="${size}" height="${size}" viewBox="0 0 64 64"><polygon points="32,3 58,18 58,46 32,61 6,46 6,18" fill="#2a3040" stroke="#4a546b" stroke-width="2"/><text x="32" y="39" text-anchor="middle" font-size="22" font-weight="800" fill="#7d889e">?</text></svg>`;
    const t = Math.min(8, Math.max(1, Math.floor(tier / 10)));
    const stars = tier % 10;
    const c = MEDAL_COLORS[t - 1];
    const abbr = RANKS[t - 1].slice(0, 2).toUpperCase();
    let dots = '';
    if (t === 8 && leaderboard) dots = `<text x="32" y="53" text-anchor="middle" font-size="10" font-weight="800" fill="#fff">#${leaderboard}</text>`;
    else for (let i = 0; i < stars; i++) dots += `<circle cx="${32 + (i - (stars - 1) / 2) * 8}" cy="51" r="2.6" fill="#fff"/>`;
    return `<svg class="medal" width="${size}" height="${size}" viewBox="0 0 64 64">
      <defs><linearGradient id="mg${t}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c}"/><stop offset="1" stop-color="#101420"/></linearGradient></defs>
      <polygon points="32,3 58,18 58,46 32,61 6,46 6,18" fill="url(#mg${t})" stroke="${c}" stroke-width="2.5"/>
      <polygon points="32,10 52,21 52,43 32,54 12,43 12,21" fill="none" stroke="rgba(255,255,255,.25)" stroke-width="1.5"/>
      <text x="32" y="36" text-anchor="middle" font-size="19" font-weight="800" fill="#fff" style="letter-spacing:.5px">${abbr}</text>${dots}</svg>`;
  }
  const rankName = (tier, lb) => {
    if (!tier) return 'Unranked / hidden';
    const t = Math.min(8, Math.floor(tier / 10)), s = tier % 10;
    if (t === 8) return lb ? `Immortal #${lb}` : 'Immortal';
    return `${RANKS[t - 1]} ${s || ''}`.trim();
  };


  // ================= screen geometry (shared by overlay, panel and setup wizard) =================

  /** Widgets are designed on a canvas that is 1080 wide (portrait) or 1920 wide (landscape).
   *  Whatever resolution you stream at, we only keep the ASPECT RATIO, and the browser source scales it. */
  function designSize(w, h) {
    w = Math.max(100, Number(w) || 1920); h = Math.max(100, Number(h) || 1080);
    return h >= w ? { w: 1080, h: Math.round(1080 * h / w) } : { w: 1920, h: Math.round(1920 * h / w) };
  }

  /** Areas where TikTok LIVE draws its own buttons / chat (portrait) or a normal title-safe margin (landscape). */
  function safeZone(dw, dh, layout) {
    if (layout === 'portrait') return { top: Math.round(dh * 154 / 1920), bottom: Math.round(dh * 422 / 1920), left: Math.round(dw * 65 / 1080), right: Math.round(dw * 173 / 1080) };
    return { top: Math.round(dh * .03), bottom: Math.round(dh * .03), left: Math.round(dw * .02), right: Math.round(dw * .02) };
  }

  function defaultScreen(layout) {
    return layout === 'portrait'
      ? { w: 1080, h: 1920, auto: true, game: { x: 0, y: 400, w: 1080, h: 608, zoom: 1, fx: .5, fy: .5 }, mapView: { on: false, x: 40, y: 430, w: 300, h: 290 } }
      : { w: 1920, h: 1080, auto: true, game: { x: 0, y: 0, w: 1920, h: 1080, zoom: 1, fx: .5, fy: .5 }, mapView: { on: false, x: 1500, y: 700, w: 300, h: 290 } };
  }
  /** settings.screen (partial, saved by the server) + defaults + temporary drag overrides -> full config */
  function screenOf(saved, layout, local) {
    const d = defaultScreen(layout), s = (saved && saved[layout]) || {}, l = local || {};
    const src = Object.assign({ w: 1920, h: 1080 }, (saved && saved.src) || {});
    return Object.assign({}, d, s, { src, game: Object.assign({}, d.game, s.game, l.game), mapView: Object.assign({}, d.mapView, s.mapView, l.mapView) });
  }
  /** Smallest zoom that still fills the capture box (no black bars). */
  const minZoom = (g, src) => Math.max(1, (src.w * g.h) / (g.w * src.h));

  // Natural heights of each widget (measured from the real CSS) so we can stack them without overlap.
  const HT = {
    wide:   { profile: 102, session: 102, form: 118, topheroes: 260, clock: 58, timers: 71, hero: 125, stats: 74, items: 74, abilities: 109, alerts: 91, postgame: 159 },
    narrow: { profile: 102, session: 102, form: 104, topheroes: 216, clock: 58, timers: 128, hero: 125, stats: 74, items: 126, abilities: 109, alerts: 91, postgame: 159 },
  };

  /** The auto-layout. Returns {widgetId: {x, y, w, s}} for every widget, given the canvas and the game-capture box. */
  function arrange(layout, dw, dh, sc, enabled) {
    const on = enabled || (() => true);
    const out = {}, g = sc.game, z = g.zoom || 1, src = sc.src, sz = safeZone(dw, dh, layout), gap = 10;

    // stack helper: place widgets one under another from y0, shrinking everything if it does not fit
    const stack = (ids, x, y0, w, yMax, hts, allowOverlap) => {
      ids = ids.filter(on);
      const total = ids.reduce((a, id) => a + hts[id], 0) + gap * Math.max(0, ids.length - 1);
      let k = 1, y = y0;
      if (y0 + total > yMax) {
        if (allowOverlap && yMax - total > sz.top) y = yMax - total; // slide up over the game instead of shrinking
        else k = Math.max(.55, (yMax - y0) / total);
      }
      for (const id of ids) { out[id] = { x, y: Math.round(y), w: Math.round(w / k), s: +k.toFixed(3) }; y += (hts[id] + gap) * k; }
      return y;
    };

    if (layout === 'portrait') {
      const x0 = Math.round(dw * .037), wC = Math.round(dw * .796), wP = Math.round(wC * .58), y0 = sz.top + 6;
      if (on('profile')) out.profile = { x: x0, y: y0, w: wP, s: 1 };
      if (on('session')) out.session = { x: x0 + wP + 12, y: y0, w: wC - wP - 12, s: 1 };
      stack(['form'], x0, y0 + 102 + gap, wC, dh, HT.wide);
      const yb = g.y + g.h + gap, yEnd = dh - sz.bottom;
      stack(['clock', 'timers', 'hero', 'stats', 'items', 'abilities'], x0, yb, wC, yEnd, HT.wide, true);
      out.topheroes = { x: x0, y: Math.min(yb, yEnd - HT.wide.topheroes), w: wC, s: 1 };
      out.alerts = { x: x0, y: g.y + 16, w: wC, s: 1 };
      out.postgame = { x: x0, y: Math.round(g.y + Math.max(8, (g.h - HT.wide.postgame) / 2)), w: wC, s: 1 };
    } else {
      const wCol = 440, xL = Math.round(dw * .0125), xR = dw - wCol - xL, y0 = Math.round(dh * .022), yMax = dh - y0;
      stack(['profile', 'session', 'form', 'topheroes'], xL, y0, wCol, yMax, HT.narrow);
      stack(['timers', 'hero', 'stats', 'items', 'abilities'], xR, y0, wCol, yMax, HT.narrow);
      out.clock = { x: Math.round((dw - 400) / 2), y: y0, w: 400, s: 1 };
      out.alerts = { x: Math.round((dw - 800) / 2), y: Math.round(dh * .14), w: 800, s: 1 };
      out.postgame = { x: Math.round((dw - 800) / 2), y: Math.round(dh * .28), w: 800, s: 1 };
    }

    // Blockers follow the game capture: map the minimap / pick-bar rectangle (in source pixels) through the crop + scale
    const f = (g.w * z) / src.w, Vw = src.w / z, Vh = Vw * g.h / g.w;
    const cL = (src.w - Vw) * g.fx, cT = (src.h - Vh) * g.fy, k = src.h / 1080;
    const mx = g.x + (0 - cL) * f, my = g.y + (790 * k - cT) * f;
    const visible = mx + 300 * k * f > g.x && my < g.y + g.h && my + 290 * k * f > g.y;
    out.minimap = { x: Math.round(visible ? mx : -5000), y: Math.round(my), w: 300, s: +(k * f).toFixed(3) };
    out.draft = { x: g.x, y: g.y, w: 1920, s: +(g.w / 1920).toFixed(3) };
    return out;
  }

  /** Exact numbers to type into OBS (Source > right-click > Transform > Edit Transform). `actual` = your real output size. */
  function obsInfo(sc, actual) {
    const d = designSize(actual.w, actual.h), f = actual.w / d.w, g = sc.game, z = g.zoom || 1, src = sc.src;
    const Vw = src.w / z, Vh = Vw * g.h / g.w;
    const cL = (src.w - Vw) * g.fx, cT = (src.h - Vh) * g.fy;
    const r = Math.round;
    const k = src.h / 1080, mm = { x: 0, y: 790 * k, w: 300 * k, h: 290 * k }, mv = sc.mapView;
    return {
      game: { x: r(g.x * f), y: r(g.y * f), w: r(g.w * f), h: r(g.h * f), cropL: r(cL), cropR: r(src.w - Vw - cL), cropT: r(cT), cropB: r(src.h - Vh - cT), zoom: +z.toFixed(2) },
      map: { x: r(mv.x * f), y: r(mv.y * f), w: r(mv.w * f), h: r(mv.h * f), cropL: r(mm.x), cropR: r(src.w - mm.x - mm.w), cropT: r(mm.y), cropB: r(src.h - mm.y - mm.h) },
    };
  }

  const api = {
    post: (u, b) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b || {}) }).then((r) => r.json()),
    get: (u) => fetch(u).then((r) => r.json()),
  };

  window.DO = { designSize, safeZone, defaultScreen, screenOf, minZoom, arrange, obsInfo, api, CDN, SIZES, WIDGETS, MODES, RANKS, esc, fmtTime, fmtNum, pct, initials, pretty, art, medal, rankName };
})();
