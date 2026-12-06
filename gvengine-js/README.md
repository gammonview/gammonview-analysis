# gvengine-js — bgsage in the browser

bgsage's C++ compiled to WebAssembly, with the networks and bearoff database of
the same bgsage release beside it. It gives **native bgsage's numbers**: the
parity test holds every cubeful equity to within 5e-6 of `BgBotAnalyzer`, which
is what `gvanalysis` runs on the Studio and in the desktop helper. A position
read in a browser and the same position read anywhere else agree.

A rollout's cubeless numbers (its probabilities and cubeless equity) are held to
5e-5 instead. Inside each trial bgsage treats plays within 1e-6 of the best
cubeful value as tied and breaks the tie on cubeless equity, and the ~1e-7 by
which WASM and native arithmetic differ can put a play on either side of that
line: a different play of equal cubeful value but different gammon chances.
Measured, that was one pick in one trial of 360, moving the mean by 7e-6; the
cubeful equity cannot move, and native x86 and arm64 differ from each other the
same way.

## Install

```bash
npm install @gammonview/engine @gammonview/gvformat
```

`@gammonview/gvformat` is a peer dependency: the dice map and the analysis
modules read OGIDs, the match equity table and `.gvab` files through it. The
engine itself needs nothing.

The package holds the JavaScript (`src/engine.js`, `src/dicemap.js`,
`src/scoregrid.js`, and the
analysis in `src/match.js`, `src/position.js` and `src/luck.js`) and the
build it drives (`dist/`): two emscripten modules, the single-threaded one and
the threaded one, the networks and the bearoff database, about 14 MB. A page
serves `dist/` itself — `create_engine` is handed a `read(name)` that fetches
from wherever it put them — so a site copies them out of `node_modules` into
its static files at build time. GammonView renames each by a content hash on
the way, so a new release is new names for every cache.

`src/entry.cpp` and `build.sh` are in the package too: the build is MPL-2.0,
and that is its source (with bgsage at the tag `bgsage.version` names).

## What it does

| Call | What it is | Same as |
|---|---|---|
| `checker(pos, {ply})` | every legal play searched at `ply`, cube-aware | BgBotAnalyzer `Nply` |
| `checker(pos, {ply, trimmed: true, played})` | every play at 1-ply; up to 16 within 0.20 at 2-ply; up to five of those within 0.08 at `ply`; `played` and the top two always at `ply` | each play's number is exact for its `eval_level` |
| `checker(pos, {ply, match: true, played})` | match analysis's staged screen, `played` in every stage, groups deepest first | `gvanalysis.checker_eval.checker_play` |
| `checker(pos, {level: "2T"})`, `"3T"` | the whole decision as the rollout levels read it: a few plays rolled out (`se`), the rest at 2-ply or 1-ply | BgBotAnalyzer `truncated2` / `truncated3` |
| `cube(pos, {ply})` | n-ply cube decision | BgBotAnalyzer `Nply` |
| `cube(pos, {level: "2T"})`, `"3T"` | 360 trials truncated at 7, 2-ply (2T) or 3-ply (3T) inside | BgBotAnalyzer `truncated2` / `truncated3` |
| `rollout(pos, boards, {level})` | up to eight named plays rolled out at 2T or 3T; a bearoff-database board also gets its exact `bearoff` probabilities | `post_move_analytics` at a rollout level — the server's `POST /position/moves` |
| `post_move(pos, after, {ply})` | one board after a play, at `ply` — for a played board a move list does not hold (an illegal play) | `post_move_analytics` |
| `post_move(pos, after, {level: "2T"})`, `"3T"` | the same board rolled out, with `se` | `post_move_analytics` at a rollout level |
| `rolls(pos)` | each of the 21 rolls with its best 1-ply play: luck's sweep, one roll to a thread | `checker()` at 1-ply, first row |

Every row but the post-move rollouts is in the parity suite.

`ply` is 1–4. Each call takes `threads` (default 1) and `budget_ms` (default ten
minutes). The answer is the engine's JSON, in BgBotAnalyzer's analytics shape,
not OGXM.

A position is bgsage's board — 26 ints from the player on roll's side, point 1
to 24, positive for the player's checkers, `board[25]` the player's bar and
`board[0]` the opponent's — plus `dice`, `cube_value`, `cube_owner`
(`"centered"`, `"player"`, `"opponent"`), `away1`/`away2` (0 for money),
`is_crawford`, `jacoby`, `beaver`.

```js
import { create_engine } from "@gammonview/engine";
import factory from "./dist/gvengine.mjs";       // or gvengine-mt.mjs

const manifest = await (await fetch("dist/manifest.json")).json();
const engine = await create_engine({
    factory, manifest,
    read: async (name) => new Uint8Array(await (await fetch(`dist/${name}`)).arrayBuffer()),
});
const { moves } = engine.checker({ board, dice: [3, 1] }, { ply: 3 });
```

Calls are synchronous and can take seconds, so in a page this runs in a Worker.

### The dice map

`@gammonview/engine/dicemap.js` is XG's Dice Distribution over an engine:
`dice_map(engine, ogid, {after, doubled, ply})` gives the equity after each of
the 36 rolls at 2-ply or 3-ply — a cube decision's own rolls (after a double
and a take with `doubled`), or a checker play's replies to the play leaving
`after`, each marked with the cube decision it leaves. `dice_grid` and
`die_averages` lay it out. It is the browser half of `gvanalysis.dicemap`, and
imports `@gammonview/gvformat` for the OGID and the match equity table, so a
page using it needs that package too (it is a peer dependency here).

`market_losers(engine, ogid, {ply})` counts a cube decision's market losers:
the sequences of our roll and their reply, out of 1296, after which we would
double and they would pass, with each roll's count out of its 36 replies. Our
roll is played at `ply`, their reply and our cube one ply below. Under a second
at 2-ply on one thread; at 3-ply, 4–13 seconds.

A position already past its market -- a double/pass, or too good -- has none to
lose, so the same count also gives its market gainers: the sequences that bring
the opponent back in (no double, or a double they would take) or win them the
game, which is what waiting costs. `decision` is the position's own cube
decision at `ply`, and says which of the two to read.

`test/dicemap.test.mjs` holds it to `dice_distribution`'s maps
(`npm run fixtures:dicemap`, which needs the repo's own environment rather than
bare bgsage): exactly at 2-ply, and at 3-ply except where the trimmed search's
cut to five plays drops the best play, which the test allows once a map and
only in the roller's disfavour. Market losers are held to `market_losers`'
counts exactly, at 2-ply.

### The score grid

`@gammonview/engine/scoregrid.js` reads one cube decision at every match score
from 7-away to 2-away for each side, XG's score matrix: the board, the cube's
value and its owner as they are, only the score moved, and no Crawford game.
`score_grid_row(engine, ogid, away1, {ply})` is one row -- the doubler `away1`
away against the taker at each of `GRID_AWAYS` -- each cell `no_double`,
`double_take`, `double_pass` or `too_good` with its three equities, or `dead`
where the cube already wins the doubler the match. A row at a time so a page
can fill the grid in as it goes; the whole grid is about two seconds at 3-ply
on one thread. `score_grid_available` and `score_grid_current` say whether a
position has one and where its own score falls. A double already offered is
read from the doubler's side, as `position_in_bgsage` reads it.

`score_grid_cell(engine, ogid, away1, away2, {level})` reads one cell rolled
out, at "truncated2" (SR+) or "truncated3" (SR++) -- the panel's cube
upgrades -- so a page can upgrade the grid a cell at a time: on one thread
about six seconds a cell at SR+ and twenty to thirty at SR++. For an engine
that takes a whole position instead -- GammonView's desktop helper, through
its relay -- `score_grid_position` writes the position at a cell's score and
`cell_from_analysis` reads the cell back out of an `analyze_position` reply.

### Analysis

The engine answers questions about one position; `gvanalysis` turns those
answers into what a reader sees. Three modules port that layer, so a page can
analyse without the service and get the service's answer:

- `@gammonview/engine/match.js` -- a whole match, as `gvanalysis.match`
  analyses it: `analyze_gvab_bgsage(gvab, engine, {preset})` returns the
  analysed `.gvab`, gzipped, and `analyze_ogxm_bgsage` the `data` dict. The
  presets without a middle tier (`PRESETS`: Quick, Fast, Deep, Deep+).
- `@gammonview/engine/position.js` -- one decision, as `POST /position`
  answers it (`position_in_bgsage`), and named plays rolled out at 2T or 3T, as
  `POST /position/moves` does (`moves_in_bgsage`).
- `@gammonview/engine/luck.js` -- a roll's luck, as `POST /luck` measures it
  (`roll_luck`, and `bgsage_luck(engine)` for a luck filler's interface).

Each is a port of named Python functions -- the file's header lists them --
and a change to one side is a change to both. `test/match.test.mjs` and
`test/position.test.mjs` hold them to the Python's own output on the same
inputs (`npm run fixtures:match`, `npm run fixtures:position`): every field the
same, every number to the fourth place. The match test takes about three
minutes on one thread; Deep+ is minutes a match more, and runs only with
`GV_SLOW=1`. They need `pako` for gzip, which is a dependency.

## Two builds

- **`gvengine.mjs`** runs anywhere. Leave `threads` at 1: it has no threads to
  start.
- **`gvengine-mt.mjs`** runs threads on WebAssembly shared memory, which a
  browser allows only on a cross-origin-isolated page (COOP `same-origin` +
  COEP `require-corp` or `credentialless`). Its pool is
  `navigator.hardwareConcurrency` threads.

## What it costs

Measured on the Studio (M-series) in Node, which is V8; a browser's own engine
may differ. Typical and worst over a seeded sample, checker plays:

| | 1 thread | 4 threads | 8 threads |
|---|---|---|---|
| 2-ply | 75 ms / 0.95 s | 21 ms / 0.27 s | — |
| 3-ply | 0.71 s / 16 s | 0.20 s / 4.3 s | 0.12 s / 2.2 s |

Trimmed 3-ply, on 911 checker decisions from real matches with the played move
passed (typical / 99th percentile / worst): **88 ms / 0.46 s / 0.67 s** on one
thread, 55 ms / 0.30 s / 0.51 s on four, 52 ms / 0.28 s / 0.49 s on eight.
Against the full search over the same decisions it chose a different play 3
times, at a worst cost of 0.00026, and no graded play's error moved by 0.01.
A one-stage cut (1-ply straight to five) missed 12 times, by up to 0.048, and
misgraded 41 plays by more than 0.02.

Cube decisions: 3-ply 54 ms on one thread, 2T 1.0 s / 2.7 s on eight. 4-ply
checker play is not interactive at any thread count (16 threads: 1.9 s / 23 s).
WASM runs n-ply search about 2.2× slower than native bgsage on one core, and
rollouts about 1.25×.

The download is the engine (~0.5 MB) plus 13 MB of networks and a 4.9 MB bearoff
database — 8.6 MB gzipped together.

## Building

```bash
./build.sh        # needs emcc (brew install emscripten), git and uv
npm test          # skips when dist/ is absent
```

`bgsage.version` is the one input. `build.sh` clones that tag of bgsage for the
C++ and takes the networks from that wheel on PyPI, so the engine and its
networks cannot come from different releases. Moving it: edit the file, rebuild,
`npm run fixtures`, `npm run fixtures:dicemap`, `npm run fixtures:match`,
`npm run fixtures:position`, `npm test`. The tests refuse fixtures from another version.

The build compiles a patched copy of the sources, never the checkout. The one
patch routes `neural_net.cpp` to its NEON path: wasm32 is neither x86 nor ARM,
so it would otherwise fall to scalar code, and emscripten's NEON translation
reproduces native numbers exactly where its AVX2 translation drifts by up to
0.003.

## Licence

`src/entry.cpp` is a modified copy of bgsage's `cpp/src/mobile.cpp` and is
**MPL-2.0**, as are bgsage's sources, networks and bearoff database that a
build compiles and copies into `dist/` (`dist/LICENSE-bgsage.txt`). Everything
else here is MIT, like the rest of the repository. Anyone shipping `dist/` must
say where the source is: bgsage's tag on GitHub, plus this directory for the
entry point and the build patch. See `THIRD-PARTY-NOTICES.md`.
