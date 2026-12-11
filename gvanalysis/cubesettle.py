# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Nicholas Vlamis

"""A full cube rollout that runs until the decision is settled.

One full rollout of a cube decision (1296 games) leaves about one double in six
open: measured over 600 doubles from match play, its median standard errors are
0.010 on No Double, 0.015 on Double/Take and 0.010 on the gap between them, and
83% of the decisions clear two of them. Running the same rollout again with
fresh dice and averaging shrinks those as the square root of the batches, so
this keeps going, one 1296-game batch at a time, until both halves of the
decision are settled or the cap is reached:

- take or pass: Double/Take against the fixed Double/Pass, by Double/Take's SE;
- double or not: against No Double, by the SE of the gap that decides it --
  Double/Pass minus No Double (No Double's SE) when the answer is a pass,
  Double/Take minus No Double when it is a take.

"Settled" is a margin beyond two standard errors. The doubling gap's own SE
needs care: No Double and Double/Take are scored on the same games, so it is far
smaller than the two SEs combined, and only an engine that reports it
(``equity_double_gap_se``) gives it per batch. Without that it is measured from
how much the gap moves between batches, which takes a few batches to trust; a
Student-t multiplier stands in for 2 until then, and before four batches the
independent combination -- larger than the truth, so it only ever keeps going --
is used.

Batches are seeded 42, 43, ..., so a rollout is repeatable, and the first batch
is exactly the single rollout this replaces.

Over those 600 doubles a cap of 4 batches (5184 games) settles 90%, for about
1.4x the games of a single rollout on average: clear decisions stop after one.
Higher caps buy little (16 batches: 94%) and their worst cases run to minutes,
against a relay that waits ten for a rollout. The SEs bgsage reports are, if
anything, cautious: across seeds the real spread was about 0.75 of them, since
stratified dice make batches more even than independent games.
"""

from __future__ import annotations

import dataclasses
import math
import statistics

BATCH_GAMES = 1296
MAX_BATCHES = 4
FIRST_SEED = 42

# Two-sided 95% Student-t quantiles by degrees of freedom (batches - 1).
_T95 = (12.71, 4.30, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23, 2.20, 2.18, 2.16, 2.14, 2.13)


def _t95(batches: int) -> float:
    df = batches - 1
    return _T95[df - 1] if 1 <= df <= len(_T95) else 2.0


@dataclasses.dataclass
class Settled:
    """The combined reading, and how it ended."""

    action: object          # the first batch's result, with the combined numbers in
    games: int
    settled: bool
    double_gap_se: float | None


def _decides(a) -> bool:
    """Whether the engine's own verdict follows from its three equities by the
    plain rule. Where it does not -- a cube the mover may not turn, a forced
    double at a match score -- the verdict is not ours to recompute from
    averages, and the single rollout stands."""
    nd, dt, dp = a.equity_nd, a.equity_dt, a.equity_dp
    return bool(a.should_double) == (min(dt, dp) > nd) and bool(a.should_take) == (dt <= dp)


def _combine(batches: list) -> tuple[object, float | None, bool]:
    """The batches' average, its SEs, and the gap's SE with whether it is
    trustworthy enough to stop on."""
    n = len(batches)
    mean = lambda f: sum(f(b) for b in batches) / n                       # noqa: E731
    pooled = lambda f: math.sqrt(sum(f(b) ** 2 for b in batches)) / n    # noqa: E731
    first = batches[0]
    probs = type(first.probs)(*(mean(lambda b, k=k: getattr(b.probs, k))
                                for k in ("win", "gammon_win", "backgammon_win",
                                          "gammon_loss", "backgammon_loss")))
    nd, dt, dp = mean(lambda b: b.equity_nd), mean(lambda b: b.equity_dt), first.equity_dp
    nd_se, dt_se = pooled(lambda b: b.equity_nd_se), pooled(lambda b: b.equity_dt_se)
    action = dataclasses.replace(
        first, probs=probs, equity_nd=nd, equity_dt=dt,
        cubeless_equity=mean(lambda b: b.cubeless_equity) if first.cubeless_equity is not None else None,
        should_double=min(dt, dp) > nd, should_take=dt <= dp,
        optimal_equity=min(dt, dp) if min(dt, dp) > nd else nd,
        equity_nd_se=nd_se, equity_dt_se=dt_se)
    reported = [getattr(b, "equity_double_gap_se", None) for b in batches]
    if all(r is not None for r in reported):
        return action, math.sqrt(sum(r * r for r in reported)) / n, True
    if n >= 4:
        gaps = [b.equity_dt - b.equity_nd for b in batches]
        return action, statistics.stdev(gaps) / math.sqrt(n), True
    return action, None, False


def settled_cube_action(analyzer, board, *, max_batches: int = MAX_BATCHES,
                        on_progress=None, **cube_kwargs) -> Settled:
    """Roll a cube decision out in seeded batches until it is settled.

    ``analyzer`` is a full-rollout ``BgBotAnalyzer``; its seed is put back to
    the first batch's when this returns, so a cached analyzer stays repeatable.
    ``on_progress(done, total)`` counts games against the cap.
    """
    total = max_batches * BATCH_GAMES
    batches: list = []
    try:
        while True:
            b = len(batches)
            analyzer.set_seed(FIRST_SEED + b)
            kw = dict(cube_kwargs)
            if on_progress is not None:
                kw["progress_callback"] = (
                    lambda done, _t, partial=None, base=b * BATCH_GAMES: on_progress(base + done, total))
            batches.append(analyzer.cube_action(board, **kw))
            if len(batches) == 1 and not _decides(batches[0]):
                return Settled(batches[0], BATCH_GAMES, True, None)
            action, gap_se, trusted = _combine(batches)
            engine_gap = all(getattr(x, "equity_double_gap_se", None) is not None for x in batches)
            done = _settled(action, gap_se, trusted, engine_gap, len(batches))
            if done or len(batches) >= max_batches:
                if on_progress is not None:
                    on_progress(total, total)
                return Settled(action, len(batches) * BATCH_GAMES, done, gap_se if trusted else None)
    finally:
        analyzer.set_seed(FIRST_SEED)


def _settled(a, gap_se, trusted: bool, engine_gap: bool, batches: int) -> bool:
    nd, dt, dp = a.equity_nd, a.equity_dt, a.equity_dp
    if abs(dp - dt) <= 2.0 * a.equity_dt_se:
        return False
    if dt > dp:                       # a pass: double vs no double is DP vs ND
        return abs(dp - nd) > 2.0 * a.equity_nd_se
    if not trusted:
        return abs(dt - nd) > 2.0 * math.hypot(a.equity_nd_se, a.equity_dt_se)
    # A gap SE measured from the batches' own spread is itself an estimate.
    k = 2.0 if engine_gap else _t95(batches)
    return abs(dt - nd) > k * gap_se
