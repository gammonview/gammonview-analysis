# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Nicholas Vlamis

"""``cubesettle`` — a full cube rollout that runs until the decision is settled.

The engine is stood in for by a table of batch results keyed by seed, so these
check the stopping rule and the arithmetic, not bgsage.

Requires bgsage (for ``CubeActionResult``).

Run directly:
    uv run python tests/test_cubesettle.py
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bgsage.types import CubeActionResult, Probabilities

from gvanalysis.cubesettle import BATCH_GAMES, FIRST_SEED, MAX_BATCHES, settled_cube_action

_checks = 0
_failures: list[str] = []


def check(cond: bool, label: str) -> None:
    global _checks
    _checks += 1
    print(("OK    " if cond else "FAIL  ") + label)
    if not cond:
        _failures.append(label)


def batch(nd, dt, nd_se=0.01, dt_se=0.015, gap_se=None, dp=1.0, **over):
    fields = dict(
        probs=Probabilities(0.7, 0.2, 0.01, 0.05, 0.001), cubeless_equity=0.6,
        equity_nd=nd, equity_dt=dt, equity_dp=dp,
        should_double=min(dt, dp) > nd, should_take=dt <= dp,
        optimal_equity=min(dt, dp) if min(dt, dp) > nd else nd,
        optimal_action="", eval_level="Rollout",
        equity_nd_se=nd_se, equity_dt_se=dt_se)
    if gap_se is not None:
        fields["equity_double_gap_se"] = gap_se
    fields.update(over)
    return CubeActionResult(**{k: v for k, v in fields.items()
                               if k in CubeActionResult.__dataclass_fields__})


class FakeAnalyzer:
    """Answers each seed from ``table``; records seeds and calls."""

    def __init__(self, table):
        self.table, self.seed, self.calls = table, FIRST_SEED, []

    def set_seed(self, seed):
        self.seed = seed

    def cube_action(self, board, **kw):
        self.calls.append(self.seed)
        cb = kw.get("progress_callback")
        if cb:
            cb(BATCH_GAMES, BATCH_GAMES)
        return self.table(self.seed)


has_gap_field = "equity_double_gap_se" in CubeActionResult.__dataclass_fields__

# -- 1. A clear decision stops after one batch ---------------------------------
an = FakeAnalyzer(lambda s: batch(0.60, 0.80))
r = settled_cube_action(an, [0] * 26)
check(an.calls == [FIRST_SEED] and r.games == BATCH_GAMES and r.settled,
      "1. a clear double/take is settled by one rollout")
check(an.seed == FIRST_SEED, "1. the analyzer's seed is put back")

# -- 2. A close one runs to the cap and says so --------------------------------
vals = {FIRST_SEED + i: (0.700 + 0.002 * i, 0.705 - 0.002 * i) for i in range(MAX_BATCHES)}
an = FakeAnalyzer(lambda s: batch(*vals[s]))
r = settled_cube_action(an, [0] * 26)
check(an.calls == list(range(FIRST_SEED, FIRST_SEED + MAX_BATCHES)),
      f"2. a close decision runs {MAX_BATCHES} batches, seeded in turn")
check(not r.settled and r.games == MAX_BATCHES * BATCH_GAMES, "2. and is reported unsettled")
nd = sum(v[0] for v in vals.values()) / MAX_BATCHES
dt = sum(v[1] for v in vals.values()) / MAX_BATCHES
check(math.isclose(r.action.equity_nd, nd) and math.isclose(r.action.equity_dt, dt),
      "2. the equities are the batches' average")
check(math.isclose(r.action.equity_nd_se, 0.01 / math.sqrt(MAX_BATCHES)),
      "2. the SE shrinks as the square root of the batches")
check(r.action.should_double == (min(r.action.equity_dt, 1.0) > r.action.equity_nd),
      "2. the verdict is recomputed from the averages")
check(an.seed == FIRST_SEED, "2. the seed is put back")

# -- 3. A pass is judged on No Double alone ------------------------------------
an = FakeAnalyzer(lambda s: batch(0.80, 1.30, nd_se=0.01, dt_se=0.03))
r = settled_cube_action(an, [0] * 26)
check(r.settled and r.games == BATCH_GAMES and not r.action.should_take,
      "3. double/pass with No Double well clear of +1 is settled at once")

# -- 4. The doubling gap: independent SEs keep going, a reported gap SE stops --
# Gap 0.03; independent 2*hypot(.01,.015)=0.036 would not settle it, the
# paired 2*0.006=0.012 does.
if has_gap_field:
    an = FakeAnalyzer(lambda s: batch(0.70, 0.73, gap_se=0.006))
    r = settled_cube_action(an, [0] * 26)
    check(r.settled and r.games == BATCH_GAMES and math.isclose(r.double_gap_se, 0.006),
          "4. with the engine's gap SE, a 0.03 doubling margin settles at once")
an = FakeAnalyzer(lambda s: batch(0.70, 0.73))
r = settled_cube_action(an, [0] * 26)
check(r.games > BATCH_GAMES, "4. without it, the independent SEs keep it going")

# -- 5. A verdict the averages cannot recompute is left alone ------------------
# The engine says no double although DT beats ND: a cube the mover may not turn.
an = FakeAnalyzer(lambda s: batch(0.60, 0.80, should_double=False))
r = settled_cube_action(an, [0] * 26)
check(an.calls == [FIRST_SEED] and not r.action.should_double,
      "5. an engine verdict the plain rule disagrees with stands, after one rollout")

# -- 5b. A dead cube: No Double and Double/Take identical -----------------------
an = FakeAnalyzer(lambda s: batch(-0.3687, -0.3687))
r = settled_cube_action(an, [0] * 26)
check(an.calls == [FIRST_SEED] and r.settled,
      "5b. a cube that changes nothing (ND == DT) is settled at once, not run to the cap")

# -- 6. Progress counts games against the cap ----------------------------------
seen = []
an = FakeAnalyzer(lambda s: batch(*vals[s]))
settled_cube_action(an, [0] * 26, on_progress=lambda d, t: seen.append((d, t)))
total = MAX_BATCHES * BATCH_GAMES
check(seen[0] == (BATCH_GAMES, total) and seen[-1] == (total, total)
      and all(a[0] <= b[0] for a, b in zip(seen, seen[1:])),
      "6. progress rises batch by batch to the cap")

print(f"\n{_checks - len(_failures)}/{_checks} checks passed.")
sys.exit(1 if _failures else 0)
