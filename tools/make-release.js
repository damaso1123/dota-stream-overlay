'use strict';
/**
 * make-release.js - run this after you change the app, then push the folder to your repo/host.
 *   1. bump "version" in package.json (e.g. 1.0.0 -> 1.1.0)
 *   2. node tools/make-release.js "What changed"
 *   3. upload / git push  (manifest.json must be at the same URL root as the files)
 * Everyone's app (and yours) will then offer "Update available" in the control panel.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const notes = process.argv.slice(2).join(' ');
const files = [];
const walk = (dir) => {
  for (const n of fs.readdirSync(path.join(ROOT, dir))) {
    const rel = dir ? `${dir}/${n}` : n, full = path.join(ROOT, rel);
    if (fs.statSync(full).isDirectory()) walk(rel); else files.push(rel);
  }
};
['lib', 'public', 'tools'].forEach(walk);
files.push('server.js', 'package.json', 'README.md');
const list = files.filter((f) => !/\.(zip|log)$/.test(f)).sort().map((p) => ({ path: p, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, p))).digest('hex') }));
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
fs.writeFileSync(path.join(ROOT, 'manifest.json'), JSON.stringify({ version, notes, files: list }, null, 2));
console.log(`manifest.json written: v${version}, ${list.length} files`);
