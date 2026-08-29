/**
 * Runs js/savefile.js against a real Slay the Spire 2 save directory and
 * reports what parsed, what did not, and whether every id maps to the card
 * database in data/fallback.json.
 *
 * The parser is pure, so this needs no browser.
 *
 *   node tools/check-savefile.mjs [savesDir]
 *
 * savesDir defaults to the macOS Steam location. It should be the directory
 * containing `history/` and `current_run_mp.save`.
 */

import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  parseRunFile, parseLiveSave, looksLikeSave, isCompletedRun, liveFingerprint,
} from '../js/savefile.js';

const DEFAULT_SAVES = path.join(
  homedir(),
  'Library/Application Support/SlayTheSpire2/steam',
);

/** Finds `<steam>/<steamId>/profileN/saves` without hard-coding the account. */
async function findSavesDir(root) {
  if (!existsSync(root)) return null;
  for (const account of await readdir(root)) {
    const accDir = path.join(root, account);
    let profiles = [];
    try { profiles = await readdir(accDir); } catch { continue; }
    for (const prof of profiles) {
      const saves = path.join(accDir, prof, 'saves');
      if (existsSync(saves)) return saves;
    }
  }
  return null;
}

const arg = process.argv[2];
const savesDir = arg || await findSavesDir(DEFAULT_SAVES);

if (!savesDir || !existsSync(savesDir)) {
  console.error('No saves directory found. Pass one explicitly:');
  console.error('  node tools/check-savefile.mjs "/path/to/profile1/saves"');
  process.exit(1);
}

console.log(`saves: ${savesDir}\n`);

/* ------------------------------------------------- card database for id check */

let knownCards = new Set();
let knownRelics = new Set();
try {
  const snap = JSON.parse(await readFile(new URL('../data/fallback.json', import.meta.url)));
  knownCards = new Set((snap.cards || []).map((c) => c.id));
  knownRelics = new Set((snap.relics || []).map((r) => r.id));
} catch {
  console.log('(no data/fallback.json — skipping id cross-check)\n');
}

/* --------------------------------------------------------------- history */

const historyDir = path.join(savesDir, 'history');
let files = [];
try {
  files = (await readdir(historyDir)).filter((f) => f.endsWith('.run'));
} catch {
  console.log('no history/ directory');
}

let ok = 0;
let failed = 0;
let wins = 0;
let abandoned = 0;
let decisions = 0;
let skips = 0;
let offers = 0;
const unknownCards = new Map();
const unknownRelics = new Map();
const characters = new Map();
const buildIds = new Map();

const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);

for (const f of files) {
  const full = path.join(historyDir, f);
  let raw;
  try {
    raw = JSON.parse(await readFile(full, 'utf8'));
  } catch (e) {
    console.log(`  ✗ ${f}: unreadable JSON — ${e.message}`);
    failed += 1;
    continue;
  }

  if (!looksLikeSave(raw)) {
    console.log(`  ✗ ${f}: does not look like a save file`);
    failed += 1;
    continue;
  }

  try {
    const run = parseRunFile(raw);
    ok += 1;
    if (run.win) wins += 1;
    if (run.abandoned) abandoned += 1;
    if (run.buildId) bump(buildIds, run.buildId);
    if (!isCompletedRun(raw)) console.log(`  ! ${f}: no win/abandoned verdict`);

    for (const p of run.players) {
      bump(characters, p.character);
      for (const d of p.deck) if (knownCards.size && !knownCards.has(d.cardId)) bump(unknownCards, d.cardId);
      for (const r of p.relics) if (knownRelics.size && !knownRelics.has(r)) bump(unknownRelics, r);
    }

    for (const d of run.decisions) {
      decisions += 1;
      offers += d.offered.length;
      if (d.skipped) skips += 1;
      for (const id of d.offered) if (knownCards.size && !knownCards.has(id)) bump(unknownCards, id);
    }
  } catch (e) {
    console.log(`  ✗ ${f}: ${e.message}`);
    failed += 1;
  }
}

console.log('── history ─────────────────────────────');
console.log(`  files            ${files.length}`);
console.log(`  parsed           ${ok}`);
console.log(`  failed           ${failed}`);
console.log(`  wins             ${wins}`);
console.log(`  abandoned        ${abandoned}`);
console.log(`  card decisions   ${decisions}`);
console.log(`  cards offered    ${offers}`);
console.log(`  skipped rewards  ${skips} (${decisions ? (skips / decisions * 100).toFixed(1) : 0}%)`);
console.log(`  characters       ${[...characters.entries()].map(([k, v]) => `${k}:${v}`).join(' ')}`);
console.log(`  build ids        ${[...buildIds.entries()].map(([k, v]) => `${k}:${v}`).join(' ')}`);

/* ------------------------------------------------------------- live save */

console.log('\n── live save ───────────────────────────');
const livePath = path.join(savesDir, 'current_run_mp.save');
if (!existsSync(livePath)) {
  console.log('  none present (no run in progress)');
} else {
  try {
    const raw = JSON.parse(await readFile(livePath, 'utf8'));
    const live = parseLiveSave(raw);
    console.log(`  run id           ${live.runId}`);
    console.log(`  ascension        ${live.ascension}   mode ${live.gameMode}`);
    console.log(`  act / floor      ${live.act} / ${live.floor}`);
    console.log(`  players          ${live.players.length} (self = index ${live.selfIndex})`);
    for (const p of live.players) {
      const size = p.deck.reduce((n, d) => n + d.normal + d.upgraded, 0);
      const up = p.deck.reduce((n, d) => n + d.upgraded, 0);
      console.log(`    ${String(p.character).padEnd(12)} deck ${String(size).padStart(3)} (${up} upgraded)  relics ${String(p.relics.length).padStart(2)}  hp ${p.hp}/${p.maxHp}  gold ${p.gold}`);
      for (const d of p.deck) if (knownCards.size && !knownCards.has(d.cardId)) bump(unknownCards, d.cardId);
      for (const r of p.relics) if (knownRelics.size && !knownRelics.has(r)) bump(unknownRelics, r);
    }
    console.log(`  decisions so far ${live.decisions.length}`);
    console.log(`  fingerprint      ${liveFingerprint(live)}`);
  } catch (e) {
    console.log(`  ✗ ${e.message}`);
  }
}

/* ------------------------------------------------------------ id mapping */

if (knownCards.size) {
  console.log('\n── id cross-check vs data/fallback.json ─');
  console.log(`  known cards ${knownCards.size}   known relics ${knownRelics.size}`);
  if (!unknownCards.size && !unknownRelics.size) {
    console.log('  ✓ every card and relic id in the save files maps to the database');
  } else {
    if (unknownCards.size) {
      console.log(`  ✗ ${unknownCards.size} unmapped card ids:`);
      for (const [id, n] of [...unknownCards].sort((a, b) => b[1] - a[1]).slice(0, 25)) {
        console.log(`      ${id} (${n}x)`);
      }
    }
    if (unknownRelics.size) {
      console.log(`  ✗ ${unknownRelics.size} unmapped relic ids:`);
      for (const [id, n] of [...unknownRelics].sort((a, b) => b[1] - a[1]).slice(0, 25)) {
        console.log(`      ${id} (${n}x)`);
      }
    }
  }
}

console.log(failed ? '\nFAILED\n' : '\nOK\n');
process.exit(failed ? 1 : 0);
