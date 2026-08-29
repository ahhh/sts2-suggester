# Spire Advisor

A live build advisor for **Slay the Spire 2**. Enter the run you are actually
playing, then get ranked card picks, a real skip score, and removal advice
scored against *your* deck rather than a generic tier list.

Single page, vanilla JavaScript, no build step. Deploys to GitHub Pages as-is.
Live save-file sync is opt-in and needs a small local helper, because browsers
refuse to open the folder the game saves into; everything else runs in the page
alone.

> Unofficial community tool. Not affiliated with or endorsed by Mega Crit.

## What it does

- Seeds your starting deck, starter relic and HP the moment you pick a character
  — including Ascender's Bane at Ascension 5+ — so mid-run reconstruction means
  entering only what changed.
- Searchable card and relic album with real card art, filtered to your
  character's pool. Search matches names, rules text and mechanics, so
  `poison` or `discard` finds cards by what they do.
- **Other characters' cards** are one toggle away in the album, for the runs
  where Kaleidoscope or Prismatic Shard hands you somebody else's colour. Off by
  default, because the rest of the time those cards cannot appear; borrowed
  cards are labelled with whose they are.
- **Hover any card or relic** — in your deck, in the offer, in the ranking, in
  the album — for the full card: art, rules text, what upgrading it would do,
  and its community numbers.
- Ranks a card reward with **Skip as a real candidate**, scored on the same
  0–100 scale.
- **Rank a card up or down yourself** before evaluating it. Each click moves it
  one Codex tier (D → C, and so on), the weighting sticks to the card across
  runs, and it shows up in the breakdown as your call rather than being folded
  invisibly into the score.
- Explains every score as an exact decomposition — the breakdown sums to the
  number shown, it is not a plausible story told alongside it.
- Ranks removal targets, and refuses to suggest cards that are Eternal and
  therefore cannot leave your deck.
- Co-op aware: party tabs, a primary player being advised, teammate presets,
  multiplayer-only cards gated to co-op runs, and statistics segmented by party
  size.
- **Reads your save folder and fills the run in by itself.** Connect the folder
  once and the deck, relics, HP, gold, act and floor mirror what the game wrote
  after the last room — no typing a 35-card deck, no telling it what you took.
- **Learns from your own runs.** Finished runs are imported from `history/*.run`,
  and the cards you actually take and win with become a fourth component of the
  score, kept separate from the community numbers rather than blended into them.
- Keeps working when the API is down, and says so rather than pretending.

## Running it

The advisor itself is a static page — any file server will do, and ES modules
will not load over `file://`.

```sh
python3 -m http.server 8777
# then open http://localhost:8777/
```

That is everything you need to enter a run by hand.

### Optional: automatic save-file tracking

To have your deck, relics, HP and floor fill themselves in while you play, also
run the save bridge in a second terminal:

```sh
node tools/sts2-bridge.mjs
```

```
  Spire Advisor — save bridge
  saves    /Users/you/Library/Application Support/SlayTheSpire2/…/saves
  history  74 completed runs
  serving  http://127.0.0.1:7788

  Leave this running and open the advisor. Ctrl+C to stop.
```

Needs **Node 18 or newer**, and no dependencies — it uses only the standard
library, so there is nothing to `npm install`. On Linux before Node 20 the
recursive directory watch is unavailable; the bridge notices, says so, and falls
back to reporting the save file's timestamp, which the page polls just the same.
It finds the save folder on its own; if it cannot, pass one:

```sh
node tools/sts2-bridge.mjs "/path/to/profile1/saves"
```

Leave it running while you play. The advisor looks for it on load and connects
by itself — there is no button to press, and no folder to pick. Stop it with
Ctrl+C; the page notices and carries on with whatever you entered by hand.

Port 7788 by default, or set one:

```sh
STS2_BRIDGE_PORT=7789 node tools/sts2-bridge.mjs
```

**Why a helper is needed at all:** browsers refuse to open the folder the game
saves into. See [Automatic tracking](#automatic-tracking) for the details, and
for the import-by-hand route that needs no helper.

## Deploying to GitHub Pages

Push to `main` and enable Pages (Settings → Pages → *Deploy from a branch* →
`main` / `/root`). There is no build step. `.nojekyll` is present so the
`js/` and `data/` directories are served verbatim.

The deployed page still works with the save bridge: the bridge runs on the
visitor's own machine and the page reaches it at `127.0.0.1`, so each person
runs their own. Nobody's save data touches the server, and visitors who never
run one simply get the manual-entry app.

## Where the numbers come from

Everything is loaded in the browser from the [Spire Codex](https://spire-codex.com/)
public REST API — no key, no proxy, CORS open. Responses are cached in
IndexedDB for 12 hours.

The interface holds one rule throughout, and it carries meaning:

| | |
|---|---|
| **Jade (cool)** | *Measured.* Community run statistics. |
| **Ember (warm)** | *Inferred.* Mechanical fit to your build. |
| **Tide (blue)** | *Yours, measured.* Your own imported run history. |
| **Iris (cold)** | *Yours.* Tiers you pushed a card by hand. |

Score bars, ledger rows and badges all obey it, so a glance tells you how much
of a recommendation is evidence, how much is inference, and how much is you.

### Measured components

`GET /api/runs/metrics/cards` supplies Codex Score, Elo, win rate, pick rate,
per-act pick rates and observation counts across ~1.27M submitted runs, in
brackets for solo, 2/3/4-player, A10+, daily and player-skill tiers.

- **Base strength** blends Codex Score, pick-rate-when-offered and win rate,
  then applies Bayesian shrinkage toward the field so a card with 40
  observations cannot outrank one with 40,000.
- **Skip** is grounded in the community's own skip rate: pick rate when offered,
  in the current act.
- **Upgrade value** uses the separate statistics that exist for upgraded copies.
- Baselines swing from 27% (solo) to 78% (4-player), so win rate is only ever
  used as a delta against the selected bracket's baseline.

Two traps in this data are handled explicitly:

- **Starter cards are excluded from statistical judgement.** Strike, Defend,
  Neutralize and friends appear in every run, so their win rate is just the
  global baseline and their "pick rate" comes from a handful of stray offers.
  Taken at face value the data brands Neutralize an F-tier card. They are scored
  on merit instead.
- **Pick rate is ignored below 200 offers**, and a bracket too thin for a given
  card widens to all-runs — visibly, with the badge saying so.

### Inferred components

The API exposes no pairwise card-synergy data, so synergy is **mechanistic**:
each card is read into `traits` (what it puts into your deck) and `wants` (what
pays it off), derived from structured fields and rules text. Synergy is then
`candidate.wants × deck.traits` + `candidate.traits × deck.wants` + archetype
concentration, with quantity on a `sqrt` curve so five Strikes do not drown out
the deck.

The extractor checks polarity, because "Gain 2 Strength" and "Enemy loses 9
Strength" mention the same word and mean opposite things — and `powers_applied`
stores magnitude without sign, so the text is the only reliable signal.

### Your own history

Connecting a save folder adds a fourth provenance. Every `.run` file records the
full card reward — every card offered, and which one was taken — so a skip is a
fact rather than an inference. From ~1,600 decisions the advisor derives, per
card, how often you take it when offered and how the runs containing it ended.

Both signals are shrunk toward a baseline by sample size, exactly as the
community statistics are: your take-rate is measured against *your own* average
take-rate (a reward holds ~3 cards, so 33% is par, and a player who skips a lot
has a lower bar), and a card is silent below four observations rather than
speaking quietly. Across a 74-run history this moves about 15 cards by more than
8 points and leaves the rest near neutral — which is the honest answer, because
74 runs is a small sample next to 1.27M.

The component appears as its own ledger row in its own colour. It is never
folded into the community number.

### Your own judgement

The up/down control on each offered card is a fourth provenance, kept separate
from the other three rather than blended into them. One step is worth exactly
`TIER_STEP` points — the width of a Codex tier band — and it is applied
unweighted and last, so the promise the control makes ("one click, one tier") is
the promise the number keeps. It appears as its own ledger row, its own colour
on the score bar, and its own legend entry.

Weightings are keyed to the card, not the offer, and live in preferences rather
than in the run: they survive a new run, they are *not* written into a run
export, and they also steer the removal advisor — a card you ranked down becomes
a better cut, one you ranked up is protected from the chop.

## Layout

```
index.html          shell
styles.css          design system
js/tags.js          mechanic extraction — traits / wants / role profile
js/data.js          provider adapter, cache, bracket fallback
js/album.js         card & relic pools, cross-colour toggle, search
js/state.js         run state, mutations, starter seeding
js/bias.js          your own per-card weighting, and the tier ladder
js/scoring.js       pick / skip / removal engines
js/ui.js            rendering
js/tooltip.js       the hover card
js/format.js        rules-text escaping, keyword colouring, clamping
js/app.js           bootstrap and event routing
js/savefile.js      .run / .save parsing — pure, no browser APIs
js/savepath.js      per-OS save locations, and Chrome's blocklist
js/bridge.js        client for the local save bridge
js/history.js       imported runs, and the personal statistic
js/watcher.js       save-folder watching via File System Access
js/storage.js       localStorage + IndexedDB
data/fallback.json  offline snapshot
tools/build-fallback.mjs   regenerates it: node tools/build-fallback.mjs
tools/check-savefile.mjs   parses a real save folder and checks id mapping
tools/sts2-bridge.mjs      local read-only save server: node tools/sts2-bridge.mjs
```

`js/data.js` exposes a `StatsProvider` base class; `SpireCodexProvider` is one
implementation. Nothing above that layer touches a URL, so a different dataset
can be swapped in without changing the UI or the scoring engine.

## Automatic tracking

The game writes plain, unencrypted JSON to disk and rewrites it after every
room:

```
<saves>/current_run_mp.save     the live run
<saves>/history/<epoch>.run     one file per completed run
```

**The browser cannot read those files.** Chromium's File System Access blocklist
marks the whole of `~/Library` (and `%APPDATA%` on Windows) `kBlockAllChildren`,
so the folder picker refuses them at any depth — "can't open this folder because
it contains system files". No path, symlink or parent folder gets around it;
Chrome resolves symlinks and checks the real path.

So a small local helper reads them instead:

```sh
node tools/sts2-bridge.mjs
```

It finds the save folder itself (Steam id and profile number are discovered, not
configured), watches it, and serves it **read-only** on `127.0.0.1:7788`. The
advisor looks for it on load and connects by itself — deck, relics, HP, gold,
act and floor then mirror what the game wrote after the last room, and finished
runs import as they appear.

The bridge never writes to the save folder, never uploads anything, and binds to
loopback so nothing outside the machine can reach it. Stop it with Ctrl+C.

Sync is silent by design — being asked to approve each of forty rooms would be
worse than typing the deck once. Two concessions to that: a field you edited by
hand wins for sixty seconds, so a correction is not stomped a moment later, and
only picking up a run or switching to a new one is announced.

What it deliberately does **not** do is guess at the reward on screen. The game
records a card choice only *after* it is made, so the offer is never in the file
while you are deciding. Entering the three cards you were offered stays manual,
and stays worth doing.

**Without the bridge**, **Import .run files** takes the same files through a
normal file input — which has no blocklist — so personal-history scoring works
in any browser. Only live sync needs the helper.

### When the bridge does not connect

| Symptom | Cause and fix |
|---|---|
| Panel still says the browser cannot open the folder | The page found no bridge. Check the terminal is still running, then press **I started it — connect**. |
| `Could not find your Slay the Spire 2 saves` | The game keeps saves elsewhere (a non-Steam copy, a moved library). Pass the folder: `node tools/sts2-bridge.mjs "/path/to/profile1/saves"` |
| `Port 7788 is already in use` | A bridge is already running, or something else holds the port. Use another: `STS2_BRIDGE_PORT=7789 node tools/sts2-bridge.mjs` — the page tries 7788, 7789 and 7790. |
| Connects, but the run never updates | The game writes only when a room is finished. Finish one and it appears within a couple of seconds. |
| Deck is right but a field you typed keeps reverting | Expected: sync owns those fields. A field you edit by hand is left alone for sixty seconds, then the file wins again. |

Verify the parser against a real save directory with:

```sh
node tools/check-savefile.mjs
```

## Not implemented

- Potion tracking. The field exists in the run state; nothing reads it yet.
- Shop, event, relic-reward and route advice.

## Privacy

Your run never leaves the browser. It is saved to `localStorage`; card data and
imported run history are held in IndexedDB. Save files are read directly in the
page and never uploaded, and the folder is opened read-only. **Clear local data**
in the Run panel erases all of it, including the imported history and the stored
folder handle.
