'use strict';
/**
 * gsi-install.js - finds your Dota 2 folder and drops the GSI config file in it.
 * Dota reads gamestate_integration_*.cfg files on startup and starts POSTing to the "uri" inside.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const FILE_NAME = 'gamestate_integration_dota2overlay.cfg';

function cfgText(port, token) {
  return `"Dota 2 Stream Overlay"
{
    "uri"       "http://127.0.0.1:${port}/gsi"
    "timeout"   "5.0"
    "buffer"    "0.1"
    "throttle"  "0.5"
    "heartbeat" "10.0"
    "data"
    {
        "provider"  "1"
        "map"       "1"
        "player"    "1"
        "hero"      "1"
        "abilities" "1"
        "items"     "1"
        "events"    "1"
    }
    "auth"
    {
        "token" "${token}"
    }
}
`;
}

/** Steam's main folder + any extra library folders listed in libraryfolders.vdf */
function steamLibraries() {
  const roots = new Set();
  const home = os.homedir();
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { encoding: 'utf8' });
      const m = out.match(/SteamPath\s+REG_SZ\s+(.+)/);
      if (m) roots.add(path.normalize(m[1].trim()));
    } catch {}
    for (const e of ['ProgramFiles(x86)', 'ProgramFiles']) if (process.env[e]) roots.add(path.join(process.env[e], 'Steam'));
  } else if (process.platform === 'darwin') {
    roots.add(path.join(home, 'Library/Application Support/Steam'));
  } else {
    roots.add(path.join(home, '.steam/steam'));
    roots.add(path.join(home, '.local/share/Steam'));
    roots.add(path.join(home, '.var/app/com.valvesoftware.Steam/.local/share/Steam'));
  }
  for (const r of [...roots]) {
    try {
      const vdf = fs.readFileSync(path.join(r, 'steamapps', 'libraryfolders.vdf'), 'utf8');
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) roots.add(path.normalize(m[1].replace(/\\\\/g, '\\')));
    } catch {}
  }
  return [...roots];
}

function findDotaCfgDirs() {
  return steamLibraries()
    .map((r) => path.join(r, 'steamapps', 'common', 'dota 2 beta', 'game', 'dota', 'cfg'))
    .filter((d) => fs.existsSync(d));
}

/** Writes the cfg. `dir` can be a custom path (the dota cfg folder or the gamestate_integration folder). */
function install(port, token, dir) {
  let targets = dir ? [dir] : findDotaCfgDirs();
  if (!targets.length) return { ok: false, error: 'Could not find your Dota 2 install. Pass the path, or copy the file by hand.' };
  const base = targets[0];
  const folder = path.basename(base) === 'gamestate_integration' ? base : path.join(base, 'gamestate_integration');
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, FILE_NAME);
  fs.writeFileSync(file, cfgText(port, token));
  return { ok: true, file };
}

module.exports = { cfgText, install, findDotaCfgDirs, FILE_NAME };
