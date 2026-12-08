'use strict';
/**
 * updater.js - one-click updates with ZERO dependencies.
 *
 * You (the developer) host the project files anywhere static (GitHub repo raw URL, GitHub Pages, any web server)
 * plus a manifest.json made by `node tools/make-release.js`. The app:
 *   1. downloads manifest.json  -> {version, notes, files:[{path, sha256}]}
 *   2. if version is newer, downloads every file, checks its sha256 against the manifest
 *   3. only when ALL files verify, swaps them in (your data/ folder and settings are never touched)
 *   4. the server restarts itself (start.bat / start.sh loop when exit code is 42)
 * Only paths under the allow-list below can be replaced, so a bad manifest can't overwrite your files elsewhere.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const ALLOWED = [/^lib\/[\w.-]+\.js$/, /^public\/[\w.-]+\.(js|css|html|svg|png|webmanifest)$/, /^tools\/[\w.-]+\.js$/, /^server\.js$/, /^package\.json$/, /^README\.md$/];

const version = () => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return '0.0.0'; } };
const cmp = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); } return 0; };
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const LOOPBACK = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/;
function checkUrl(url) { // updates must come over https (plain http only for local testing)
  if (!/^https:\/\//.test(url) && !LOOPBACK.test(url)) throw new Error('Update address must start with https://');
}
const SAFE_VERSION = /^\d+\.\d+\.\d+$/, SHA = /^[0-9a-f]{64}$/;

async function fetchOk(url, asBuffer) {
  checkUrl(url);
  const r = await fetch(url, { headers: { 'user-agent': 'dota-overlay-updater', 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`${r.status} for ${url}`);
  return asBuffer ? Buffer.from(await r.arrayBuffer()) : r.json();
}

async function check(baseUrl) {
  if (!baseUrl) return { configured: false, current: version() };
  const base = baseUrl.replace(/\/+$/, '');
  const m = await fetchOk(base + '/manifest.json');
  if (!SAFE_VERSION.test(String(m.version))) throw new Error('Bad version in manifest');
  return { configured: true, current: version(), latest: m.version, notes: m.notes || '', available: cmp(m.version, version()) > 0, files: (m.files || []).length };
}

async function apply(baseUrl) {
  const base = baseUrl.replace(/\/+$/, '');
  const m = await fetchOk(base + '/manifest.json');
  if (!SAFE_VERSION.test(String(m.version))) throw new Error('Bad version in manifest');
  if (cmp(m.version, version()) <= 0) return { updated: 0, version: version() };
  const staged = [];
  for (const f of m.files || []) { // 1) download + verify everything first
    const p = String(f.path);
    if (p.includes('..') || !ALLOWED.some((re) => re.test(p))) continue; // silently skip anything outside the allow-list
    if (!SHA.test(String(f.sha256))) throw new Error(`Bad checksum entry for ${p}. Update cancelled.`);
    const buf = await fetchOk(`${base}/${p}`, true);
    if (buf.length > 5e6) throw new Error(`${p} is too large. Update cancelled.`);
    if (sha(buf) !== f.sha256) throw new Error(`Checksum mismatch for ${p}. Update cancelled, nothing was changed.`);
    staged.push([p, buf]);
  }
  for (const [p, buf] of staged) { // 2) only now touch the real files
    const dest = path.join(ROOT, p);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest + '.new', buf);
    fs.renameSync(dest + '.new', dest);
  }
  return { updated: staged.length, version: m.version };
}

module.exports = { check, apply, version };
