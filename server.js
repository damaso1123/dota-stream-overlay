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
if (DEMO) process.env.OPENDOTA_BASE = `http://127.0.0.1:${PORT}/mock/api`;
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- settings (saved to data/settings.json) ----------
const DEFAULTS = {
  accountId: null,
  token: crypto.randomBytes(8).toString('hex'),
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
let saveTimer = null;
const saveSettings = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(SETTINGS_FILE, JSON.stringify(settings, null, 2), () => {}), 400);
};

// ---------- runtime state ----------
let live = { connected: false, mode: 'idle', phase: 'none' };
let lastGsiAt = 0;
let lastRaw = null;
let account = null;       // what OpenDota told us
let accountError = null;
let heroes = {};          // hero id -> {short, name}
let lastMatch = null;     // summary shown on the post-game card
let warnedNoToken = false;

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
const updateUrl = () => settings.updateUrl || appConfig.updateUrl || '';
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
  lastRaw = raw;
  lastGsiAt = Date.now();

  // Optional token check. If Dota sends a token and it is wrong, drop the payload.
  const tok = raw.auth && raw.auth.token;
  if (tok && tok !== settings.token) return false;
  if (!tok && !warnedNoToken) { warnedNoToken = true; console.log('[gsi] payload had no auth token (fine, the server only listens on this PC).'); }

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

const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 5e6) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  switch (route) {
    case 'POST /gsi': {
      let raw; try { raw = await readBody(req); } catch { res.writeHead(400); return res.end(); }
      handleGsi(raw); res.writeHead(200); return res.end();
    }
    case 'GET /events': {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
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
      for (const k of ['theme', 'widgets', 'layout', 'mmr', 'calibrate', 'opendotaKey', 'screen', 'setupDone', 'platform', 'updateUrl']) if (k in b) {
        if (b[k] && typeof b[k] === 'object') deepMerge(settings[k], b[k]); else settings[k] = b[k];
      }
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
      if (typeof b.set === 'number') { settings.mmr.current = b.set; if (settings.session.startMmr == null) settings.session.startMmr = b.set; }
      if (typeof b.delta === 'number' && settings.mmr.current != null) settings.mmr.current += b.delta;
      saveSettings(); broadcast(); return json(res, 200, { ok: true });
    }
    case 'POST /api/alert': { // webhook: anything (Stream Deck, TikFinity, Streamer.bot...) can pop an alert
      const b = await readBody(req);
      pushAlert({ kind: b.kind || 'custom', title: String(b.title || 'ALERT').slice(0, 40), sub: String(b.sub || '').slice(0, 80) });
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
      const b = await readBody(req);
      return json(res, 200, gsiInstall.install(PORT, settings.token, b.dir));
    }
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  try {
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
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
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
