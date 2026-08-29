/**
 * Slay the Spire 2 save-file parser.
 *
 * The game writes plain, unencrypted JSON to disk:
 *   saves/current_run_mp.save   the live run, rewritten after every room
 *   saves/history/<epoch>.run   one file per completed run
 *
 * Both share a shape. The live save adds `current_act_index`, `save_time` and
 * `visited_map_coords`; the history file adds `win`, `was_abandoned` and
 * `killed_by_*`.
 *
 * Card rewards are the valuable part: every offer records the full set of cards
 * shown *and* which one was taken, so a skipped reward is a first-class fact
 * rather than something inferred from a deck diff.
 *
 * This module is pure. It touches no browser API and no app state, so it can be
 * run against real save files under Node — see tools/check-savefile.mjs.
 */

/**
 * Game ids are namespaced (`CARD.FEEL_NO_PAIN`, `RELIC.BURNING_BLOOD`,
 * `CHARACTER.IRONCLAD`). The Codex API uses the bare tail (`FEEL_NO_PAIN`),
 * which is also what `state.normalizeId` produces, so stripping the prefix is
 * the whole of the mapping. Verified against 361/361 distinct card ids in a
 * 74-run history with zero misses.
 */
export function bareId(namespaced) {
  const s = String(namespaced ?? '');
  const dot = s.indexOf('.');
  return (dot === -1 ? s : s.slice(dot + 1)).toUpperCase();
}

/** `CHARACTER.IRONCLAD` -> `IRONCLAD`. Kept separate for intent at call sites. */
export const characterId = bareId;

/** A save file is JSON, but not every JSON file is a save file. */
export function looksLikeSave(obj) {
  return !!obj && typeof obj === 'object'
    && Array.isArray(obj.players)
    && Array.isArray(obj.map_point_history);
}

/** History files carry a verdict; the live save does not. */
export function isCompletedRun(obj) {
  return looksLikeSave(obj) && (typeof obj.win === 'boolean' || typeof obj.was_abandoned === 'boolean');
}

/* ------------------------------------------------------------------ deck */

/**
 * The game stores one entry per physical card, with `current_upgrade_level`
 * absent on unupgraded copies. The app models a deck as one row per card id
 * carrying `normal` and `upgraded` counts, so this collapses the list.
 *
 * Upgrade level can exceed 1 (searing/repeat upgrades); anything above zero is
 * "upgraded" as far as the advisor is concerned, because the statistics only
 * distinguish base from upgraded.
 */
export function parseDeck(rawDeck) {
  const byId = new Map();
  for (const c of rawDeck || []) {
    const id = bareId(c.id);
    if (!id) continue;
    let row = byId.get(id);
    if (!row) { row = { cardId: id, normal: 0, upgraded: 0 }; byId.set(id, row); }
    if ((c.current_upgrade_level || 0) > 0) row.upgraded += 1;
    else row.normal += 1;
  }
  return [...byId.values()];
}

/** Relics are a flat id list in the app; the game carries pickup floors too. */
export function parseRelics(rawRelics) {
  const seen = new Set();
  const out = [];
  for (const r of rawRelics || []) {
    const id = bareId(r.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/* ------------------------------------------------------- card decisions */

/**
 * Every card reward in the run, flattened across acts and players.
 *
 * A reward where nothing carries `was_picked` is a genuine skip — the player
 * was offered cards and took none. That is the signal the advisor's own Skip
 * scoring has no other way to observe.
 *
 * @returns {Array<{playerId:number, act:number, mapPointIndex:number,
 *   mapPointType:string, offered:string[], picked:string|null, skipped:boolean,
 *   upgraded:Set<string>}>}
 */
export function parseCardDecisions(save) {
  const out = [];
  const acts = save.map_point_history || [];

  acts.forEach((act, actIndex) => {
    (act || []).forEach((point, mapPointIndex) => {
      for (const stats of point.player_stats || []) {
        const choices = stats.card_choices;
        if (!Array.isArray(choices) || choices.length === 0) continue;

        const offered = [];
        const upgraded = new Set();
        let picked = null;

        for (const choice of choices) {
          const card = choice.card || {};
          const id = bareId(card.id);
          if (!id) continue;
          offered.push(id);
          if ((card.current_upgrade_level || 0) > 0) upgraded.add(id);
          if (choice.was_picked) picked = id;
        }
        if (!offered.length) continue;

        out.push({
          playerId: stats.player_id ?? null,
          act: actIndex + 1,
          mapPointIndex,
          mapPointType: point.map_point_type || 'unknown',
          offered,
          picked,
          skipped: picked === null,
          upgraded,
        });
      }
    });
  });

  return out;
}

/* --------------------------------------------------------- completed run */

/**
 * A finished run, reduced to what personal statistics need.
 *
 * `start_time` doubles as the history filename and is stable across re-reads,
 * so it is the natural primary key — re-importing a folder cannot create
 * duplicates.
 */
export function parseRunFile(save) {
  if (!looksLikeSave(save)) throw new Error('not a Slay the Spire 2 save file');

  const players = (save.players || []).map((p, i) => ({
    index: i,
    netId: p.net_id ?? null,
    character: characterId(p.character || p.character_id),
    deck: parseDeck(p.deck),
    relics: parseRelics(p.relics),
    maxHp: p.max_hp ?? null,
    hp: p.current_hp ?? null,
    gold: p.gold ?? null,
  }));

  return {
    runId: save.start_time ?? null,
    startedAt: save.start_time ? save.start_time * 1000 : null,
    buildId: save.build_id || null,
    schemaVersion: save.schema_version ?? null,
    seed: save.seed || null,
    ascension: save.ascension ?? 0,
    gameMode: save.game_mode || 'standard',
    partySize: players.length,
    win: save.win === true,
    abandoned: save.was_abandoned === true,
    runTime: save.run_time ?? null,
    killedBy: normaliseKilledBy(save),
    players,
    decisions: parseCardDecisions(save),
    floorsCleared: (save.map_point_history || []).reduce((n, a) => n + (a?.length || 0), 0),
  };
}

/** `NONE.NONE` is the game's way of saying "nothing killed them". */
function normaliseKilledBy(save) {
  const enc = save.killed_by_encounter;
  const evt = save.killed_by_event;
  const real = (x) => x && x !== 'NONE.NONE';
  if (real(enc)) return bareId(enc);
  if (real(evt)) return bareId(evt);
  return null;
}

/* -------------------------------------------------------------- live run */

/**
 * The live save, in the shape the advisor's run state wants.
 *
 * Floor is derived from `visited_map_coords` rather than stored directly: the
 * game tracks position on the act's map, and the number of coords visited in
 * the current act is how far up it the player has climbed. Acts before the
 * current one contribute their full length.
 *
 * @param {object} save   parsed current_run_mp.save
 * @param {number|string|null} selfNetId  which player is the user, when known
 */
export function parseLiveSave(save, selfNetId = null) {
  if (!looksLikeSave(save)) throw new Error('not a Slay the Spire 2 save file');

  const actIndex = save.current_act_index ?? 0;
  const history = save.map_point_history || [];

  // Rooms finished in earlier acts, plus progress through this one.
  const priorFloors = history.slice(0, actIndex).reduce((n, a) => n + (a?.length || 0), 0);
  const thisAct = Math.max(
    (save.visited_map_coords || []).length,
    history[actIndex]?.length || 0,
  );

  const players = (save.players || []).map((p, i) => ({
    index: i,
    netId: p.net_id ?? null,
    character: characterId(p.character_id || p.character),
    deck: parseDeck(p.deck),
    relics: parseRelics(p.relics),
    hp: p.current_hp ?? null,
    maxHp: p.max_hp ?? null,
    gold: p.gold ?? null,
    potions: (p.potions || []).map((x) => bareId(x.id)),
  }));

  // Without an explicit identity the first player is the local one: the game
  // writes the host's own record first in its save.
  let selfIndex = 0;
  if (selfNetId != null) {
    const found = players.findIndex((p) => String(p.netId) === String(selfNetId));
    if (found >= 0) selfIndex = found;
  }

  return {
    runId: save.start_time ?? null,
    savedAt: save.save_time ? save.save_time * 1000 : null,
    buildId: save.build_id || null,
    ascension: save.ascension ?? 0,
    gameMode: save.game_mode || 'standard',
    act: actIndex + 1,
    floor: priorFloors + thisAct,
    players,
    selfIndex,
    decisions: parseCardDecisions(save),
    /** Rooms resolved so far — the cheapest "has anything happened?" check. */
    roomsResolved: history.reduce((n, a) => n + (a?.length || 0), 0),
  };
}

/**
 * A fingerprint that changes exactly when the run has moved on.
 *
 * `save_time` alone is not enough: the game rewrites the file on quit without
 * anything having changed, and two rooms can share a wall-clock second. Rooms
 * resolved plus deck sizes catches real progress, and is cheap to compare.
 */
export function liveFingerprint(live) {
  if (!live) return '';
  const decks = live.players
    .map((p) => `${p.deck.reduce((n, d) => n + d.normal + d.upgraded, 0)}:${p.relics.length}:${p.hp}`)
    .join('|');
  return `${live.runId}/${live.roomsResolved}/${live.act}/${live.floor}/${decks}`;
}
