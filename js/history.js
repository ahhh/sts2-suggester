/**
 * Personal run history, and the statistic derived from it.
 *
 * Imported `.run` files land in IndexedDB keyed by the run's start time, so
 * re-reading the same folder is idempotent. From those runs we derive, per card:
 * how often you were offered it, how often you took it, and how those runs
 * ended.
 *
 * The honesty problem this module exists to solve: across a 74-run history a
 * typical card is offered fewer than a dozen times. Raw personal rates at that
 * sample size are noise — take a card twice, win once, and a naive reading
 * calls it a 50% win rate. So the personal number is shrunk toward the
 * community's, exactly as `scoring.baseStrength` shrinks a thin bracket toward
 * the field, and the UI reports the observation count next to it.
 *
 * Nothing here leaves the browser.
 */

import { historyPut, historyAll, historyKeys, historyClear } from './storage.js';
import { parseRunFile, looksLikeSave } from './savefile.js';

/**
 * Offers needed before your own pick rate is worth anything on its own. Below
 * this the number is mostly prior; the shrinkage curve handles the transition
 * smoothly rather than switching at a threshold.
 */
const PERSONAL_PRIOR = 12;

/**
 * Below this many offers, your take-rate is not reported at all. Shrinkage
 * alone would keep a single observation small but not silent, and a component
 * that appears in the ledger saying "you take it: 1/1 offers" reads as evidence
 * when it is noise.
 */
const MIN_OFFERS_TO_SPEAK = 4;

/** Runs containing the card before an outcome rate is worth reporting. */
const MIN_RUNS_TO_SPEAK = 4;

/** Shrinkage prior for win rate — outcomes are noisier than preferences. */
const WIN_PRIOR = 8;

/** Runs needed before a personal win rate is reported at all. */
const MIN_RUNS_FOR_WR = 8;

let cache = null;

/* ------------------------------------------------------------------ import */

/**
 * Adds one parsed save to the store.
 * @returns {'added'|'duplicate'|'invalid'}
 */
export async function importRunSave(raw) {
  if (!looksLikeSave(raw)) return 'invalid';
  let run;
  try {
    run = parseRunFile(raw);
  } catch {
    return 'invalid';
  }
  if (run.runId == null) return 'invalid';

  const existing = await historyKeys();
  if (existing.includes(run.runId)) return 'duplicate';

  await historyPut(run.runId, serialise(run));
  cache = null;
  return 'added';
}

/** Which run ids are already stored — lets a folder scan skip known files. */
export async function knownRunIds() {
  return new Set(await historyKeys());
}

export async function clearHistory() {
  await historyClear();
  cache = null;
}

/**
 * `decisions[].upgraded` is a Set, which structured-clone handles but which
 * serialises awkwardly across versions. Store it as an array.
 */
function serialise(run) {
  return {
    ...run,
    decisions: run.decisions.map((d) => ({ ...d, upgraded: [...d.upgraded] })),
  };
}

/* ------------------------------------------------------------- aggregation */

/**
 * Walks every stored run once and builds the per-card table.
 *
 * A decision counts toward a card when the card was *offered*, which is the
 * denominator that matters: "you took this 7 of the 9 times you saw it" is a
 * statement about your preference, and it needs the skips to be meaningful.
 *
 * Only the local player's decisions count. In co-op the save records a
 * teammate's rewards too, and their choices are not evidence about yours.
 */
export async function loadHistory() {
  if (cache) return cache;

  const runs = await historyAll();
  const cards = new Map();
  const characters = new Map();
  let wins = 0;
  let abandoned = 0;

  const row = (id) => {
    let r = cards.get(id);
    if (!r) {
      r = { cardId: id, offered: 0, picked: 0, runsWithCard: 0, winsWithCard: 0 };
      cards.set(id, r);
    }
    return r;
  };

  for (const run of runs) {
    if (run.win) wins += 1;
    if (run.abandoned) abandoned += 1;

    const self = run.players?.[0];
    const selfPlayerId = selfDecisionId(run);

    const ch = self?.character;
    if (ch) {
      const c = characters.get(ch) || { character: ch, runs: 0, wins: 0 };
      c.runs += 1;
      if (run.win) c.wins += 1;
      characters.set(ch, c);
    }

    for (const d of run.decisions || []) {
      if (selfPlayerId != null && d.playerId != null && d.playerId !== selfPlayerId) continue;
      for (const id of d.offered) row(id).offered += 1;
      if (d.picked) row(d.picked).picked += 1;
    }

    // Deck membership at the end of the run is what ties a card to an outcome.
    for (const entry of self?.deck || []) {
      const r = row(entry.cardId);
      r.runsWithCard += 1;
      if (run.win) r.winsWithCard += 1;
    }
  }

  cache = {
    runs: runs.length,
    wins,
    abandoned,
    winRate: runs.length ? (wins / runs.length) * 100 : null,
    cards,
    characters: [...characters.values()].sort((a, b) => b.runs - a.runs),
  };
  return cache;
}

/**
 * The local player's id within a run's decision records.
 *
 * `players[0]` is the local player (the game writes its own record first), and
 * the run file numbers players from 1 in `player_stats`. Solo runs have a
 * single stream and need no filtering.
 */
function selfDecisionId(run) {
  if ((run.players?.length || 0) <= 1) return null;
  return 1;
}

/* ----------------------------------------------------------- the statistic */

/**
 * Your own record with a card, as a 0-100 component comparable with the other
 * scoring inputs.
 *
 * Two independent signals, each shrunk by its own sample size:
 *   preference — how often you take it when offered, against how often you take
 *                any card when offered (your personal baseline)
 *   outcome    — how runs containing it ended, against your overall win rate
 *
 * Returns null when there is nothing to say, so the caller can omit the
 * component entirely rather than contributing a confident 50.
 *
 * @returns {{value:number, offered:number, picked:number, pickRate:number|null,
 *   runsWithCard:number, winRate:number|null, detail:Array}|null}
 */
export function personalStat(history, cardId) {
  if (!history || !history.runs) return null;
  const row = history.cards.get(cardId);
  if (!row || (!row.offered && !row.runsWithCard)) return null;

  const detail = [];
  let value = 50;

  // Your baseline take-rate: without it, "you picked this 80% of the time"
  // means nothing, because a reward has ~3 cards and one gets taken.
  const baselinePick = personalBaselinePickRate(history);

  let pickRate = null;
  if (row.offered >= MIN_OFFERS_TO_SPEAK) {
    pickRate = (row.picked / row.offered) * 100;
    // Shrink the *rate* toward the baseline, then measure the delta from what
    // survives. Shrinking the delta alone lets one observation move the score
    // by ten points, because the raw delta it scales is enormous.
    const k = row.offered / (row.offered + PERSONAL_PRIOR);
    const shrunk = baselinePick + (pickRate - baselinePick) * k;
    const delta = (shrunk - baselinePick) * 0.45;
    value += delta;
    detail.push({
      label: 'You take it',
      value: `${row.picked}/${row.offered} offers`,
      note: `${pickRate.toFixed(0)}% vs your ${baselinePick.toFixed(0)}% average`,
      delta,
    });
  }

  let winRate = null;
  if (row.runsWithCard >= MIN_RUNS_TO_SPEAK && history.runs >= MIN_RUNS_FOR_WR && history.winRate != null) {
    winRate = (row.winsWithCard / row.runsWithCard) * 100;
    const k = row.runsWithCard / (row.runsWithCard + WIN_PRIOR);
    const shrunk = history.winRate + (winRate - history.winRate) * k;
    const delta = (shrunk - history.winRate) * 0.35;
    value += delta;
    detail.push({
      label: 'Your runs with it',
      value: `${row.winsWithCard}/${row.runsWithCard} won`,
      note: `${winRate.toFixed(0)}% vs your ${history.winRate.toFixed(0)}% overall`,
      delta,
    });
  }

  if (!detail.length) return null;

  return {
    value: Math.max(0, Math.min(100, value)),
    offered: row.offered,
    picked: row.picked,
    pickRate,
    runsWithCard: row.runsWithCard,
    winRate,
    detail,
  };
}

/**
 * How often you take *any* card you are offered. This is the baseline a single
 * card's take-rate is measured against, and it is a real number rather than an
 * assumed one: a player who skips a lot has a low baseline, and a card they
 * take half the time is a card they like.
 */
let baselineCache = null;
export function personalBaselinePickRate(history) {
  if (baselineCache?.for === history) return baselineCache.value;
  let offered = 0;
  let picked = 0;
  for (const row of history.cards.values()) {
    offered += row.offered;
    picked += row.picked;
  }
  const value = offered ? (picked / offered) * 100 : 33;
  baselineCache = { for: history, value };
  return value;
}

/** Cards you have seen most, for the history panel. */
export function topCards(history, n = 12) {
  return [...history.cards.values()]
    .filter((r) => r.offered >= 3)
    .sort((a, b) => (b.picked / b.offered) - (a.picked / a.offered) || b.offered - a.offered)
    .slice(0, n);
}
