'use strict';
/**
 * server.js - the brain. Zero dependencies, plain Node 18+.
 *
 *   Dota 2 --POST /gsi--> [ this server ] --SSE /events--> overlay pages (OBS / TikTok LIVE Studio)
 *                              |  ^
 *                              |  +-- control panel (/panel) changes settings via /api/*
 *                              +----- OpenDota API (account, rank, recent matches)
 *
 * Run:  node server.js            (real use)
 *       node server.js --demo     (fake OpenDota + use tools/simulate.js to fake a match)
 *       node server.js --install-gsi [dota cfg folder]
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { normalize, Tracker } = require('./lib/gsi');
const { parseAccountId, fetchAccount, loadHeroes } = require('./lib/opendota');
const gsiInstall = require('./lib/gsi-install');
const mock = require('./lib/mock');
const updater = require('./lib/updater');
const { execFile } = require('child_process');

// ---------- CLI ----------
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const PORT = Number(opt('--port', process.env.PORT || 3737));
const HOST = opt('--host', process.env.HOST || '127.0.0.1'); // 127.0.0.1 = only this PC can reach it
const DEMO = flag('--demo');
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SETTINGS_FILE = path.join(DATA_DIR, DEMO ? 'settings.demo.json' : 'settings.json');
if (!['127.0.0.1', 'localhost', '::1'].includes(HOST)) console.log(`\n  WARNING: listening on ${HOST}. Other devices on your network can reach this app.\n`);
if (DEMO) process.env.OPENDOTA_BASE = `http://127.0.0.1:${PORT}/mock/api`;
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- settings (saved to data/settings.json) ----------
const DEFAULTS = {
  accountId: null,
  token: crypto.randomBytes(16).toString('hex'),
  opendotaKey: '',
  calibrate: false,
  theme: { accent: '#d4a84b', accent2: '#66c0f4', opacity: 0.9 },
  mmr: { current: null, perMatch: 25, auto: false },
  session: { wins: 0, losses: 0, startedAt: Date.now(), startMmr: null, results: [], lastCounted: null },
  setupDone: false,
  platform: 'both',   // tiktok | obs | both (chosen in the setup wizard)
  updateUrl: '',
  screen: { src: { w: 1920, h: 1080 }, landscape: {}, portrait: {} }, // output size, game-capture box, auto-arrange (see public/shared.js)
  widgets: { landscape: {}, portrait: {} }, // overrides of {on, mode} per widget (defaults live in public/shared.js)
  layout: { landscape: {}, portrait: {} },  // overrides of {x, y, s} per widget
};

function deepMerge(base, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') deepMerge(base[k], v);
    else base[k] = v;
  }
  return base;
}

let settings = JSON.parse(JSON.stringify(DEFAULTS));
try { deepMerge(settings, JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))); } catch {}
// v1 shipped orange/teal as the default look; move anyone still on those to the new Dota-style colours
if (settings.theme.accent === '#ff5a3c' && settings.theme.accent2 === '#37d6c4') settings.theme = { accent: '#d4a84b', accent2: '#66c0f4', opacity: 0.9 };

// ---------- settings validation ----------
// Every change from the browser is merged into a COPY and only kept if the copy still looks right.
// This stops garbage (wrong types, huge values, CSS tricks in colours) from being stored.
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const isNum = (v, lo, hi) => typeof v === 'number' && isFinite(v) && v >= lo && v <= hi;
const optional = (v, f) => v === undefined || f(v);
const KEY = /^[a-z0-9_]{1,40}$/;
function validSettings(s) {
  try {
    if (JSON.stringify(s).length > 100000) return false;
    const t = s.theme, m = s.mmr;
    if (!isObj(t) || !/^#[0-9a-fA-F]{3,8}$/.test(t.accent) || !/^#[0-9a-fA-F]{3,8}$/.test(t.accent2) || !isNum(t.opacity, 0, 1)) return false;
    if (!isObj(m) || !(m.current === null || isNum(m.current, -1000, 20000)) || !isNum(m.perMatch, 0, 500) || typeof m.auto !== 'boolean') return false;
    if (typeof s.calibrate !== 'boolean' || typeof s.setupDone !== 'boolean' || !['tiktok', 'obs', 'both'].includes(s.platform)) return false;
    if (typeof s.opendotaKey !== 'string' || !/^[\w-]{0,80}$/.test(s.opendotaKey)) return false;
    for (const L of ['landscape', 'portrait']) {
      const sc = s.screen[L];
      if (!isObj(sc) || !isObj(s.widgets[L]) || !isObj(s.layout[L])) return false;
      if (!optional(sc.w, (v) => isNum(v, 100, 16000)) || !optional(sc.h, (v) => isNum(v, 100, 16000)) || !optional(sc.auto, (v) => typeof v === 'boolean')) return false;
      for (const box of [sc.game, sc.mapView]) {
        if (box === undefined) continue;
        if (!isObj(box)) return false;
        for (const k of ['x', 'y', 'w', 'h']) if (!optional(box[k], (v) => isNum(v, -20000, 20000))) return false;
        if (!optional(box.zoom, (v) => isNum(v, 0.1, 20)) || !optional(box.fx, (v) => isNum(v, 0, 1)) || !optional(box.fy, (v) => isNum(v, 0, 1)) || !optional(box.on, (v) => typeof v === 'boolean')) return false;
      }
      for (const [id, w] of Object.entries(s.widgets[L])) if (!KEY.test(id) || !isObj(w) || !optional(w.on, (v) => typeof v === 'boolean') || !optional(w.mode, (v) => ['always', 'game', 'idle', 'post', 'mini', 'draft'].includes(v))) return false;
      for (const [id, p] of Object.entries(s.layout[L])) if (!KEY.test(id) || !isObj(p) || !['x', 'y', 'w', 's'].every((k) => optional(p[k], (v) => isNum(v, -20000, 20000)))) return false;
    }
    const src = s.screen.src;
    return isObj(src) && isNum(src.w, 100, 16000) && isNum(src.h, 100, 16000);
  } catch { return false; }
}
// If an old or hand-edited settings file has a bad value, reset just that part instead of refusing every later change.
(function repairSettings() {
  if (validSettings(settings)) return;
  const fresh = JSON.parse(JSON.stringify(DEFAULTS));
  for (const k of ['theme', 'mmr', 'calibrate', 'setupDone', 'platform', 'opendotaKey', 'screen', 'widgets', 'layout']) {
    if (!validSettings(Object.assign(JSON.parse(JSON.stringify(fresh)), { [k]: settings[k] }))) settings[k] = fresh[k];
  }
  if (!validSettings(settings)) settings = fresh;
})();
let saveTimer = null;
const saveSettings = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(SETTINGS_FILE, JSON.stringify(settings, null, 2), { mode: 0o600 }, () => {}), 400); // 0600: the file holds your auth token
};

// ---------- runtime state ----------
let live = { connected: false, mode: 'idle', phase: 'none' };
let lastGsiAt = 0;
let lastRaw = null;
let account = null;       // what OpenDota told us
let accountError = null;
let heroes = {};          // hero id -> {short, name}
let lastMatch = null;     // summary shown on the post-game card

const tracker = new Tracker({ lastCounted: () => settings.session.lastCounted });

// ---------- Server-Sent Events (one-way push to overlays) ----------
const clients = new Set();
function snapshot() {
  const s = settings.session;
  let streak = { type: '', n: 0 };
  for (let i = s.results.length - 1; i >= 0; i--) {
    if (!streak.type) streak = { type: s.results[i], n: 1 };
    else if (s.results[i] === streak.type) streak.n++;
    else break;
  }
  const m = settings.mmr;
  return {
    now: Date.now(),
    live,
    account,
    accountError,
    lastMatch,
    session: { wins: s.wins, losses: s.losses, startedAt: s.startedAt, results: s.results.slice(-10), streak,
      mmrDelta: m.current != null && s.startMmr != null ? m.current - s.startMmr : null },
    mmr: m.current,
    settings: { theme: settings.theme, widgets: settings.widgets, layout: settings.layout, calibrate: settings.calibrate, screen: settings.screen },
  };
}
let bcTimer = null;
function broadcast() { // coalesce bursts: at most ~7 pushes per second
  if (bcTimer) return;
  bcTimer = setTimeout(() => {
    bcTimer = null;
    const msg = `data: ${JSON.stringify(snapshot())}\n\n`;
    for (const c of clients) c.write(msg);
  }, 140);
}
function pushAlert(a) {
  const msg = `event: alert\ndata: ${JSON.stringify(a)}\n\n`;
  for (const c of clients) c.write(msg);
}

// ---------- updates ----------
let updateInfo = null;
const appConfig = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'app.config.json'), 'utf8')); } catch { return {}; } })();
// The update source is fixed on purpose: only app.config.json or --update-url can set it. If a web page could change it,
// any website you visit could point the app at its own code and get it installed.
const updateUrl = () => opt('--update-url', appConfig.updateUrl || '');
async function autoCheck() { try { updateInfo = await updater.check(updateUrl()); } catch (e) { updateInfo = { configured: !!updateUrl(), current: updater.version(), error: e.message }; } }

// ---------- OpenDota ----------
async function connectAccount(id) {
  const accId = parseAccountId(id);
  if (!accId) throw new Error('That does not look like a Dota account ID.');
  settings.accountId = accId;
  saveSettings();
  await refreshAccount();
  return account;
}
async function refreshAccount() {
  if (!settings.accountId) return;
  try {
    account = await fetchAccount(settings.accountId, settings.opendotaKey);
    accountError = null;
    if (!Object.keys(heroes).length) heroes = await loadHeroes(DATA_DIR, settings.opendotaKey, DEMO ? 'heroes.demo.json' : 'heroes.json');
  } catch (e) {
    accountError = e.message;
  }
  broadcast();
}

// ---------- GSI ----------
function handleGsi(raw) {
  // The token in the .cfg file proves the payload came from the Dota client we configured. No token or the wrong one: drop it.
  const tok = raw && raw.auth && raw.auth.token;
  if (typeof tok !== 'string' || tok !== settings.token) return false;
  delete raw.auth; // never keep the token in anything we can show or send
  lastRaw = raw;
  lastGsiAt = Date.now();
  

  const res = tracker.update(normalize(raw));
  live = res.live;

  // Auto-connect: Dota tells us which account is playing.
  if (!settings.accountId && live.player && live.player.accountId) connectAccount(live.player.accountId).catch(() => {});

  if (res.matchEnd) onMatchEnd(res.matchEnd);
  for (const a of res.alerts) pushAlert(a);
  broadcast();
  return true;
}

function onMatchEnd({ won, matchId }) {
  const s = settings.session;
  s.lastCounted = matchId;
  if (won) s.wins++; else s.losses++;
  s.results.push(won ? 'W' : 'L');
  if (s.results.length > 40) s.results.shift();
  if (settings.mmr.auto && settings.mmr.current != null) settings.mmr.current += won ? settings.mmr.perMatch : -settings.mmr.perMatch;
  const p = live.player, h = live.hero;
  lastMatch = {
    matchId, won, endedAt: Date.now(), duration: Math.max(0, live.clock),
    hero: { short: h.short, name: (heroes[h.id] && heroes[h.id].name) || '' },
    k: p.kills, d: p.deaths, a: p.assists, lh: p.lh, dn: p.dn, gpm: p.gpm, xpm: p.xpm, netWorth: p.netWorth,
    heroDamage: p.heroDamage, towerDamage: p.towerDamage,
  };
  saveSettings();
  // OpenDota needs a little time to see the new match
  setTimeout(refreshAccount, 45 * 1000);
  setTimeout(refreshAccount, 4 * 60 * 1000);
}

setInterval(() => { // GSI went quiet (Dota closed / back in menu): mark disconnected
  if (live.connected && Date.now() - lastGsiAt > 15000) { live = { connected: false, mode: 'idle', phase: 'none' }; broadcast(); }
}, 2000);
setInterval(refreshAccount, 10 * 60 * 1000);

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const ROUTES = { '/': 'panel.html', '/panel': 'panel.html', '/setup': 'setup.html', '/overlay/landscape': 'overlay.html', '/overlay/portrait': 'overlay.html' };

const SEC = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
// Pages may only load their own scripts; pictures may come from Valve's CDN and Steam avatars; nobody may frame us except ourselves.
const CSP = "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'";
const json = (res, code, obj) => { res.writeHead(code, { ...SEC, 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };

// Browser attacks on a local server: any website you visit can try to talk to http://localhost:3737 (CSRF), or point its own
// domain at 127.0.0.1 (DNS rebinding). Two checks stop both: the Host header must be us, and a browser's Origin header (if present) must be us.
const LOOPBACK_HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`];
const ANY_HOST = HOST === '0.0.0.0' || HOST === '::';
const ALLOWED_HOSTS = new Set([...LOOPBACK_HOSTS, `${HOST}:${PORT}`]);
function allowedRequest(req) {
  if (!ANY_HOST && !ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true; // not a browser cross-site request (Dota, Stream Deck, curl...)
  try { const o = new URL(origin); return o.protocol === 'http:' && (ANY_HOST ? o.host.toLowerCase() === String(req.headers.host || '').toLowerCase() : ALLOWED_HOSTS.has(o.host.toLowerCase())); } catch { return false; } // "null" origins land here
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 1e6) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  switch (route) {
    case 'POST /gsi': {
      let raw; try { raw = await readBody(req); } catch { res.writeHead(400); return res.end(); }
      if (!isObj(raw)) { res.writeHead(400); return res.end(); }
      if (!handleGsi(raw)) { res.writeHead(401); return res.end(); }
      res.writeHead(200); return res.end();
    }
    case 'GET /events': {
      if (clients.size >= 50) { res.writeHead(503); return res.end(); }
      res.writeHead(200, { ...SEC, 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clients.delete(res); clearInterval(ping); });
      return;
    }
    case 'GET /api/state': return json(res, 200, snapshot());
    case 'GET /api/heroes': return json(res, 200, heroes);
    case 'GET /api/raw': return json(res, 200, lastRaw || {});
    case 'GET /api/version': return json(res, 200, { version: updater.version() });
    case 'GET /api/status': return json(res, 200, {
      demo: DEMO, port: PORT, gsiConnected: live.connected, lastGsiAgo: lastGsiAt ? Date.now() - lastGsiAt : null,
      gsiAccountId: (live.player && live.player.accountId) || null, accountId: settings.accountId, accountError,
      mode: live.mode, phase: live.phase, calibrate: settings.calibrate, mmr: settings.mmr, theme: settings.theme,
      opendotaKey: !!settings.opendotaKey, widgets: settings.widgets, screen: settings.screen, setupDone: settings.setupDone, platform: settings.platform,
      version: updater.version(), updateUrl: updateUrl(), update: updateInfo,
    });
    case 'GET /api/cfg': {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': `attachment; filename="${gsiInstall.FILE_NAME}"` });
      return res.end(gsiInstall.cfgText(PORT, settings.token));
    }
    case 'POST /api/connect': {
      const b = await readBody(req);
      try { await connectAccount(b.id); return json(res, 200, { ok: !accountError, error: accountError, account }); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
    }
    case 'POST /api/open': openApp(`http://localhost:${PORT}/panel`); return json(res, 200, { ok: true });
    case 'POST /api/disconnect': settings.accountId = null; account = null; saveSettings(); broadcast(); return json(res, 200, { ok: true });
    case 'POST /api/refresh': await refreshAccount(); return json(res, 200, { ok: !accountError, error: accountError });
    case 'POST /api/settings': { // partial update; only these keys are allowed
      const b = await readBody(req);
      const next = JSON.parse(JSON.stringify(settings)); // merge into a copy first
      for (const k of ['theme', 'widgets', 'layout', 'mmr', 'calibrate', 'opendotaKey', 'screen', 'setupDone', 'platform']) if (k in b) {
        if (isObj(b[k]) && isObj(next[k])) deepMerge(next[k], b[k]); else next[k] = b[k];
      }
      if (!validSettings(next)) return json(res, 400, { ok: false, error: 'Invalid settings value.' });
      settings = next;
      saveSettings(); broadcast(); return json(res, 200, { ok: true });
    }
    case 'POST /api/layout/reset': {
      const b = await readBody(req);
      if (b.layout === 'landscape' || b.layout === 'portrait') { settings.layout[b.layout] = {}; settings.widgets[b.layout] = {}; settings.screen[b.layout] = Object.assign(settings.screen[b.layout] || {}, { auto: true }); }
      saveSettings(); broadcast(); return json(res, 200, { ok: true });
    }
    case 'POST /api/session/reset': {
      const s = settings.session;
      Object.assign(s, { wins: 0, losses: 0, results: [], startedAt: Date.now(), startMmr: settings.mmr.current });
      saveSettings(); broadcast(); return json(res, 200, { ok: true });
    }
    case 'POST /api/mmr': {
      const b = await readBody(req);
      if (typeof b.set === 'number' && b.set >= -1000 && b.set <= 20000) { settings.mmr.current = b.set; if (settings.session.startMmr == null) settings.session.startMmr = b.set; }
      if (typeof b.delta === 'number' && Math.abs(b.delta) <= 1000 && settings.mmr.current != null) settings.mmr.current = Math.max(-1000, Math.min(20000, settings.mmr.current + b.delta));
      saveSettings(); broadcast(); return json(res, 200, { ok: true });
    }
    case 'POST /api/alert': { // webhook: anything (Stream Deck, TikFinity, Streamer.bot...) can pop an alert
      const b = await readBody(req);
      pushAlert({ kind: String(b.kind || 'custom').replace(/[^\w-]/g, '').slice(0, 20) || 'custom', // ends up in a CSS class, so plain words only
         title: String(b.title || 'ALERT').slice(0, 40), sub: String(b.sub || '').slice(0, 80) });
      return json(res, 200, { ok: true });
    }
    case 'GET /api/update/check': {
      try { updateInfo = await updater.check(updateUrl()); } catch (e) { updateInfo = { configured: !!updateUrl(), current: updater.version(), error: e.message }; }
      return json(res, 200, updateInfo);
    }
    case 'POST /api/update/apply': {
      try {
        const r = await updater.apply(updateUrl());
        json(res, 200, Object.assign({ ok: true, restarting: r.updated > 0 }, r));
        if (r.updated > 0) setTimeout(() => process.exit(42), 800); // launcher script restarts us (exit code 42)
      } catch (e) { json(res, 500, { ok: false, error: e.message }); }
      return;
    }
    case 'POST /api/install-gsi': {
      return json(res, 200, gsiInstall.install(PORT, settings.token)); // auto-detect only: a web page must not choose where files get written
    }
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  try {
    if (!allowedRequest(req)) { res.writeHead(403, SEC); return res.end('Forbidden'); }
    const url = new URL(req.url, 'http://x');
    if (DEMO && url.pathname.startsWith('/mock/api')) {
      const data = mock.handle(url.pathname);
      return data ? json(res, 200, data) : json(res, 404, {});
    }
    if (req.method !== 'GET' || url.pathname === '/events' || url.pathname.startsWith('/api/')) {
      if ((await api(req, res, url)) !== false) return;
      if (url.pathname.startsWith('/api/') || req.method !== 'GET') { res.writeHead(404); return res.end(); }
    }
    // static files
    const rel = ROUTES[url.pathname] || decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); } // no ../ tricks
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      const ext = path.extname(file);
      res.writeHead(200, { ...SEC, 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store', ...(ext === '.html' ? { 'content-security-policy': CSP } : {}) });
      res.end(buf);
    });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

// Open the panel in an app-style window (Edge/Chrome --app mode = no tabs, looks like a desktop app)
function openApp(url) {
  const done = () => {};
  if (process.platform === 'win32') execFile('cmd', ['/c', 'start', '', 'msedge', '--app=' + url], (e) => { if (e) execFile('cmd', ['/c', 'start', '', url], done); });
  else if (process.platform === 'darwin') execFile('open', [url], done);
  else execFile('xdg-open', [url], done);
}

// ---------- start ----------
if (flag('--install-gsi')) {
  const r = gsiInstall.install(PORT, settings.token, opt('--install-gsi'));
  console.log(r.ok ? `GSI config written to:\n  ${r.file}\nNow add  -gamestateintegration  to Dota 2's Steam launch options and restart Dota.` : r.error);
  saveSettings();
  setTimeout(() => process.exit(r.ok ? 0 : 1), 500);
} else {
  server.listen(PORT, HOST, async () => {
    saveSettings();
    heroes = await loadHeroes(DATA_DIR, settings.opendotaKey, DEMO ? 'heroes.demo.json' : 'heroes.json');
    if (settings.accountId) refreshAccount();
    if (flag('--auto-install')) { const r = gsiInstall.install(PORT, settings.token); console.log(r.ok ? '  GSI config installed: ' + r.file : '  (Dota folder not found yet - the setup wizard will help)'); }
    if (updateUrl()) { setTimeout(autoCheck, 4000); setInterval(autoCheck, 6 * 3600 * 1000); }
    if (flag('--open')) openApp(`http://localhost:${PORT}/${settings.setupDone ? 'panel' : 'setup'}`);
    console.log(`\n  Dota 2 Stream Overlay ${DEMO ? '(DEMO MODE)' : ''}\n`);
    console.log(`  Control panel : http://localhost:${PORT}/panel`);
    console.log(`  Landscape     : http://localhost:${PORT}/overlay/landscape   (OBS size 1920x1080)`);
    console.log(`  Portrait      : http://localhost:${PORT}/overlay/portrait    (OBS size 1080x1920)\n`);
  });
}
