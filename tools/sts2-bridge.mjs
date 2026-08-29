#!/usr/bin/env node
/**
 * Spire Advisor save bridge.
 *
 * Chrome refuses to hand a web page anything under `~/Library` — Chromium's
 * blocklist marks the whole tree `kBlockAllChildren`, and the same applies to
 * `%APPDATA%` on Windows. That is where Slay the Spire 2 keeps its saves, so a
 * page cannot read them however the user is asked to pick the folder.
 *
 * This process can. It watches the save folder and serves it read-only on
 * localhost, so the advisor gets live sync back:
 *
 *   node tools/sts2-bridge.mjs
 *
 * Endpoints (all JSON, CORS open to localhost pages):
 *   GET /status   whether a run is live, and the fingerprint of the last write
 *   GET /live     current_run_mp.save
 *   GET /history  list of completed run filenames
 *   GET /run/:id  one .run file
 *
 * It never writes to the save folder, never uploads anything, and binds to
 * 127.0.0.1 so nothing outside this machine can reach it.
 */

import { createServer } from 'node:http';
import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync, watch } from 'node:fs';
import { homedir, platform } from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.STS2_BRIDGE_PORT || 7788);
const HOST = '127.0.0.1';

/* --------------------------------------------------------------- locating */

/**
 * Godot maps `user://` to the platform's app-data directory. Slay the Spire 2
 * sets `use_custom_user_dir`, so there is no `Godot/app_userdata` segment:
 * Windows uses Roaming AppData, macOS Application Support, Linux ~/.local/share.
 */
function gameRoots() {
  const home = homedir();
  switch (platform()) {
    case 'darwin':
      return [path.join(home, 'Library/Application Support/SlayTheSpire2')];
    case 'win32':
      return [
        path.join(process.env.APPDATA || path.join(home, 'AppData/Roaming'), 'SlayTheSpire2'),
        path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData/Local'), 'SlayTheSpire2'),
      ];
    default:
      return [
        path.join(home, '.local/share/SlayTheSpire2'),
        path.join(home, '.steam/steam/steamapps/compatdata'),
      ];
  }
}

/**
 * Walks down to the directory holding `current_run_mp.save` or `history/`.
 * The Steam id and profile number differ per player, so they are discovered
 * rather than configured.
 */
async function findSavesDir(root, depth = 0) {
  if (!existsSync(root) || depth > 5) return null;

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }

  const names = new Set(entries.map((e) => e.name));
  if (names.has('current_run_mp.save') || names.has('history')) return root;

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    // Skip the big, obviously irrelevant trees.
    if (['shader_cache', 'vulkan', 'logs', 'localization_override'].includes(e.name)) continue;
    const found = await findSavesDir(path.join(root, e.name), depth + 1);
    if (found) return found;
  }
  return null;
}

async function locate() {
  const override = process.argv[2] || process.env.STS2_SAVES_DIR;
  if (override) {
    const dir = await findSavesDir(path.resolve(override));
    if (dir) return dir;
    console.error(`No save files under ${override}`);
    process.exit(1);
  }
  for (const root of gameRoots()) {
    const dir = await findSavesDir(root);
    if (dir) return dir;
  }
  return null;
}

/* ------------------------------------------------------------- watching */

const state = {
  savesDir: null,
  /** Bumped on every write the watcher sees; the page polls this. */
  revision: 0,
  lastEvent: null,
};

function startWatching(dir) {
  try {
    // Recursive watch covers `history/` too. Supported on macOS and Windows;
    // on Linux it may throw, in which case the page's polling still works
    // because /status re-stats the file on every request.
    watch(dir, { recursive: true }, (_type, filename) => {
      if (!filename) return;
      if (!filename.endsWith('.save') && !filename.endsWith('.run')) return;
      state.revision += 1;
      state.lastEvent = { file: String(filename), at: Date.now() };
    });
  } catch {
    console.log('  (recursive watch unavailable — the page will poll instead)');
  }
}

/* ------------------------------------------------------------- serving */

const json = (res, code, body) => {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    // The advisor may be served from localhost, 127.0.0.1, or a Pages domain.
    // This process exposes read-only game data on a loopback socket, so the
    // permissive origin is a deliberate choice rather than an oversight.
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(text);
};

/** Rejects anything that is not a plain `<digits>.run` filename. */
function safeRunName(id) {
  return /^[0-9]{1,20}\.run$/.test(id) ? id : null;
}

async function readJsonFile(file) {
  const raw = await readFile(file, 'utf8');
  return JSON.parse(raw);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }
  if (req.method !== 'GET') return json(res, 405, { error: 'GET only' });

  const dir = state.savesDir;
  if (!dir) return json(res, 503, { error: 'no save folder found' });

  try {
    if (url.pathname === '/status') {
      const live = path.join(dir, 'current_run_mp.save');
      let liveInfo = null;
      if (existsSync(live)) {
        const s = await stat(live);
        liveInfo = { size: s.size, modified: s.mtimeMs };
      }
      // The revision the page compares against must move even when the
      // recursive watch is unavailable (it is not supported everywhere), so it
      // is derived from what is actually on disk rather than from watch events
      // alone. Without this the page would never refetch on those platforms.
      const stamp = liveInfo ? `${Math.round(liveInfo.modified)}:${liveInfo.size}` : 'none';
      return json(res, 200, {
        ok: true,
        bridge: 'sts2-advisor',
        version: 1,
        savesDir: dir,
        revision: `${state.revision}/${stamp}`,
        lastEvent: state.lastEvent,
        live: liveInfo,
      });
    }

    if (url.pathname === '/live') {
      const file = path.join(dir, 'current_run_mp.save');
      if (!existsSync(file)) return json(res, 404, { error: 'no run in progress' });
      // A save caught mid-write parses as invalid JSON; say so plainly and let
      // the page try again on its next poll rather than serving a broken body.
      try {
        return json(res, 200, await readJsonFile(file));
      } catch {
        return json(res, 409, { error: 'save is being written' });
      }
    }

    if (url.pathname === '/history') {
      const hdir = path.join(dir, 'history');
      if (!existsSync(hdir)) return json(res, 200, { runs: [] });
      const files = (await readdir(hdir)).filter((f) => f.endsWith('.run'));
      return json(res, 200, { runs: files });
    }

    if (url.pathname.startsWith('/run/')) {
      const name = safeRunName(decodeURIComponent(url.pathname.slice(5)));
      if (!name) return json(res, 400, { error: 'bad run id' });
      const file = path.join(dir, 'history', name);
      // Defence in depth: the name is already validated, but confirm the
      // resolved path really sits inside the history folder.
      const hdir = path.join(dir, 'history');
      if (!path.resolve(file).startsWith(path.resolve(hdir) + path.sep)) {
        return json(res, 400, { error: 'bad run id' });
      }
      if (!existsSync(file)) return json(res, 404, { error: 'no such run' });
      return json(res, 200, await readJsonFile(file));
    }

    return json(res, 404, { error: 'unknown endpoint' });
  } catch (err) {
    return json(res, 500, { error: String(err.message || err) });
  }
});

/* ---------------------------------------------------------------- start */

const dir = await locate();
if (!dir) {
  console.error('Could not find your Slay the Spire 2 saves.');
  console.error('Looked in:');
  for (const r of gameRoots()) console.error(`  ${r}`);
  console.error('\nPass the folder explicitly:');
  console.error('  node tools/sts2-bridge.mjs "/path/to/profile1/saves"');
  process.exit(1);
}

state.savesDir = dir;
startWatching(dir);

let runCount = 0;
try {
  runCount = (await readdir(path.join(dir, 'history'))).filter((f) => f.endsWith('.run')).length;
} catch { /* no history yet */ }

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  Spire Advisor — save bridge');
  console.log(`  saves    ${dir}`);
  console.log(`  history  ${runCount} completed run${runCount === 1 ? '' : 's'}`);
  console.log(`  serving  http://${HOST}:${PORT}`);
  console.log('');
  console.log('  Leave this running and open the advisor. Ctrl+C to stop.');
  console.log('');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use — the bridge may already be running.`);
    console.error(`Use a different port with:  STS2_BRIDGE_PORT=7789 node tools/sts2-bridge.mjs`);
  } else {
    console.error(String(err));
  }
  process.exit(1);
});
