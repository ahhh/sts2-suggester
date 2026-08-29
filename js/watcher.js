/**
 * Save-folder watching, via the File System Access API.
 *
 * The browser cannot watch a directory. What it can do, once the user has
 * granted a directory handle, is re-read that directory cheaply on a timer —
 * which for a game that rewrites its save after every room is indistinguishable
 * from watching.
 *
 * What we read:
 *   current_run_mp.save   the live run — mirrored into app state
 *   history/*.run         completed runs — imported into personal history
 *
 * The handle is kept in IndexedDB so the folder does not have to be picked
 * again, but permission is not persisted by the browser: on a new session the
 * user gets a one-click re-grant rather than a fresh directory picker.
 *
 * Chrome and Edge only. Everywhere else `isSupported()` is false and the app
 * falls back to manual file import, which is why nothing here is on the
 * critical path for the rest of the application.
 */

import { handlePut, handleGet } from './storage.js';

const HANDLE_KEY = 'stsSaveDir';

/** The game rewrites the save after each room; 2s keeps up without churn. */
const POLL_MS = 2000;

/** Files bigger than this are not save files and are not worth reading. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;

export function isSupported() {
  return typeof globalThis.showDirectoryPicker === 'function';
}

const state = {
  dir: null,          // FileSystemDirectoryHandle for .../saves
  timer: null,
  running: false,
  lastLiveFingerprint: '',
  lastLiveModified: 0,
  seenRunFiles: new Set(),
  status: 'idle',     // idle | watching | denied | unsupported | error
  error: null,
};

export function watchStatus() {
  return { status: state.status, error: state.error, connected: !!state.dir };
}

/* --------------------------------------------------------------- granting */

/**
 * Prompts for the saves directory. Must be called from a user gesture.
 *
 * The user may pick either `.../profileN/saves` or a parent; `resolveSavesDir`
 * walks down to the directory that actually holds the save files, so the
 * instruction "choose your Slay the Spire 2 save folder" does not have to be
 * precise about which level.
 */
export async function connect() {
  if (!isSupported()) { state.status = 'unsupported'; return null; }
  const picked = await globalThis.showDirectoryPicker({ id: 'sts2-saves', mode: 'read' });
  const saves = await resolveSavesDir(picked);
  if (!saves) {
    state.status = 'error';
    state.error = 'That folder does not contain a Slay the Spire 2 save. Look for a folder containing “current_run_mp.save” or a “history” folder.';
    return null;
  }
  state.dir = saves;
  state.status = 'watching';
  state.error = null;
  await handlePut(HANDLE_KEY, saves);
  return saves;
}

/**
 * Reconnects to a previously granted folder without a picker, when the browser
 * still considers permission granted. Returns false when the user must click.
 */
export async function reconnectSilently() {
  if (!isSupported()) { state.status = 'unsupported'; return false; }
  const handle = await handleGet(HANDLE_KEY);
  if (!handle) return false;
  try {
    const perm = await handle.queryPermission({ mode: 'read' });
    if (perm !== 'granted') { state.status = 'denied'; return false; }
    state.dir = handle;
    state.status = 'watching';
    return true;
  } catch {
    return false;
  }
}

/** Re-requests permission on a stored handle. Must be called from a gesture. */
export async function regrant() {
  const handle = await handleGet(HANDLE_KEY);
  if (!handle) return false;
  try {
    const perm = await handle.requestPermission({ mode: 'read' });
    if (perm !== 'granted') { state.status = 'denied'; return false; }
    state.dir = handle;
    state.status = 'watching';
    state.error = null;
    return true;
  } catch {
    return false;
  }
}

export async function hasStoredHandle() {
  return !!(await handleGet(HANDLE_KEY));
}

/**
 * Accepts any folder at or above the saves directory and walks to the real one.
 * Handles the common case of picking the Steam account or profile folder.
 */
async function resolveSavesDir(dir, depth = 0) {
  if (depth > 4) return null;
  let hasHistory = false;
  let hasLive = false;
  const subdirs = [];

  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === 'directory') {
      if (name === 'history') hasHistory = true;
      subdirs.push(handle);
    } else if (name === 'current_run_mp.save' || name.endsWith('.save')) {
      if (name === 'current_run_mp.save') hasLive = true;
    }
  }
  if (hasHistory || hasLive) return dir;

  // Descend the likely path: steam/<id>/profileN/saves
  for (const sub of subdirs) {
    const found = await resolveSavesDir(sub, depth + 1);
    if (found) return found;
  }
  return null;
}

/* ---------------------------------------------------------------- polling */

/**
 * Starts the poll loop.
 *
 * @param {object} handlers
 * @param {(live:object, raw:object) => void} handlers.onLive   live save changed
 * @param {(raw:object, name:string) => Promise<void>} handlers.onRun  new .run file
 * @param {(err:Error) => void} [handlers.onError]
 */
export function start(handlers) {
  stop();
  state.running = true;
  const tick = async () => {
    if (!state.running) return;
    try {
      await poll(handlers);
    } catch (err) {
      // A revoked permission is the expected failure; surface it and stand down
      // rather than looping on an error every two seconds.
      state.status = 'denied';
      state.error = err?.message || String(err);
      handlers.onError?.(err);
      stop();
      return;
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
  state.dir = null;
  state.status = 'idle';
  state.lastLiveFingerprint = '';
  state.lastLiveModified = 0;
  state.seenRunFiles.clear();
}

/** One pass over the folder. */
async function poll(handlers) {
  if (!state.dir) return;

  await pollLive(handlers);
  await pollHistory(handlers);
}

async function pollLive(handlers) {
  let fileHandle;
  try {
    fileHandle = await state.dir.getFileHandle('current_run_mp.save');
  } catch {
    return; // no run in progress
  }

  const file = await fileHandle.getFile();
  // `lastModified` is the cheap gate: parsing an 800KB save every 2s is waste
  // when the game has not written since the last pass.
  if (file.lastModified === state.lastLiveModified) return;
  state.lastLiveModified = file.lastModified;
  if (file.size > MAX_FILE_BYTES) return;

  let raw;
  try {
    raw = JSON.parse(await file.text());
  } catch {
    // The game may be mid-write; the next tick will catch the complete file.
    return;
  }
  handlers.onLive?.(raw, file);
}

async function pollHistory(handlers) {
  let historyDir;
  try {
    historyDir = await state.dir.getDirectoryHandle('history');
  } catch {
    return;
  }

  for await (const [name, handle] of historyDir.entries()) {
    if (handle.kind !== 'file' || !name.endsWith('.run')) continue;
    if (state.seenRunFiles.has(name)) continue;
    state.seenRunFiles.add(name);

    try {
      const file = await handle.getFile();
      if (file.size > MAX_FILE_BYTES) continue;
      const raw = JSON.parse(await file.text());
      await handlers.onRun?.(raw, name);
    } catch {
      // A corrupt or half-written run file should not stop the scan; it stays
      // in `seenRunFiles` so it is not retried every two seconds.
    }
  }
}

/**
 * Marks run files as already imported, so the first poll after a reload does
 * not re-announce every historical run.
 */
export function primeSeenRunFiles(names) {
  for (const n of names) state.seenRunFiles.add(n);
}
