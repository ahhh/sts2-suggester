/**
 * Client for the local save bridge (`tools/sts2-bridge.mjs`).
 *
 * The File System Access API cannot reach the game's saves: Chromium blocks the
 * whole `~/Library` tree with `kBlockAllChildren`, and `%APPDATA%` likewise, so
 * no amount of folder-picking gets there. A tiny local process can read them
 * and serve them on loopback, which is what this talks to.
 *
 * Polling is cheap because `/status` returns a small change token that only
 * moves when the run actually does — the big save file is fetched only when it
 * changes. The token combines watch events with the live file's mtime and size,
 * so it works on platforms where recursive directory watching is unavailable.
 */

const DEFAULT_PORT = 7788;

/** Ports tried when looking for a bridge, in order. */
const PORTS = [DEFAULT_PORT, 7789, 7790];

/** How often to ask the bridge whether anything changed. */
const POLL_MS = 1500;

/** A poll must not outlive its own interval, or requests pile up. */
const TIMEOUT_MS = 1200;

const state = {
  base: null,
  timer: null,
  running: false,
  /** Opaque change token from the bridge; null means "nothing seen yet". */
  revision: null,
  status: 'idle', // idle | connected | unreachable
  savesDir: null,
  seenRuns: new Set(),
};

export function bridgeStatus() {
  return {
    status: state.status,
    connected: !!state.base && state.status === 'connected',
    base: state.base,
    savesDir: state.savesDir,
  };
}

async function getJson(url, ms = TIMEOUT_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/**
 * Finds a running bridge. Returns its base URL, or null when none is up —
 * which is the normal case for anyone who has not started one, so it must stay
 * quiet rather than logging failures.
 */
export async function discover() {
  for (const port of PORTS) {
    const base = `http://127.0.0.1:${port}`;
    try {
      const status = await getJson(`${base}/status`, 600);
      if (status?.bridge === 'sts2-advisor') {
        state.base = base;
        state.savesDir = status.savesDir || null;
        state.status = 'connected';
        return base;
      }
    } catch { /* try the next port */ }
  }
  state.status = 'unreachable';
  return null;
}

/**
 * Starts polling.
 *
 * @param {object} handlers
 * @param {(raw:object) => void} handlers.onLive  live save changed
 * @param {(raw:object, name:string) => Promise<void>} handlers.onRun  new .run
 * @param {(s:object) => void} [handlers.onStatusChange]
 */
export function start(handlers) {
  stop();
  state.running = true;

  const tick = async () => {
    if (!state.running) return;
    try {
      await poll(handlers);
      if (state.status !== 'connected') {
        state.status = 'connected';
        handlers.onStatusChange?.(bridgeStatus());
      }
    } catch {
      // The bridge was closed, or the machine went to sleep. Say so once and
      // keep trying, so restarting it reconnects without touching the page.
      if (state.status === 'connected') {
        state.status = 'unreachable';
        state.revision = null;
        handlers.onStatusChange?.(bridgeStatus());
      }
    }
    if (state.running) state.timer = setTimeout(tick, POLL_MS);
  };
  tick();
}

export function stop() {
  state.running = false;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
}

export function disconnect() {
  stop();
  state.base = null;
  state.status = 'idle';
  state.revision = null;
  state.savesDir = null;
  state.seenRuns.clear();
}

/** Marks runs as already imported so a reload does not re-announce them. */
export function primeSeenRuns(names) {
  for (const n of names) state.seenRuns.add(n);
}

async function poll(handlers) {
  if (!state.base) throw new Error('no bridge');

  const status = await getJson(`${state.base}/status`);
  state.savesDir = status.savesDir || state.savesDir;

  // First poll of a session: pick up whatever is already there. The revision is
  // an opaque token — the bridge derives it from watch events *and* the live
  // file's mtime, so it still moves where recursive watching is unsupported.
  const first = state.revision === null;
  if (!first && status.revision === state.revision) return;
  state.revision = status.revision;

  if (status.live) {
    try {
      const raw = await getJson(`${state.base}/live`, 4000);
      handlers.onLive?.(raw);
    } catch {
      // 409 while the game is mid-write; the next poll catches it.
    }
  }

  const { runs = [] } = await getJson(`${state.base}/history`);
  for (const name of runs) {
    if (state.seenRuns.has(name)) continue;
    state.seenRuns.add(name);
    try {
      const raw = await getJson(`${state.base}/run/${encodeURIComponent(name)}`, 4000);
      await handlers.onRun?.(raw, name);
    } catch { /* skip an unreadable run rather than stalling the scan */ }
  }
}
