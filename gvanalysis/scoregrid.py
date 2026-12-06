# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Nicholas Vlamis

"""The score grid: one cube decision read at every match score from 7-away to
2-away for each side -- ND, D/T, D/P or TG in each cell -- so a player can see
where a position stops being a double, or starts being a pass, as the score
moves. The board, the cube's value and its owner are the position's own; only
the score changes. No Crawford game is in it: a 1-away side is outside the grid.

The browser's grid is ``gvengine-js/src/scoregrid.js``, and the cells here are
its cells: ``{away1, away2, dead, action, nd, dt, dp, level}``, the doubler
``away1`` away, equities the doubler's, normalized as ``analyze_position``
gives them. A cell whose cube already wins the doubler the match -- the cube
at 4 with them 4-away -- has nothing to double for and is ``dead``.

``gvformat`` keeps a grid on its decision as ``score_grid``, so a ``.gvap``
written with one opens with it (``gvan-position --grid --out``).

Cost is 36 cube decisions: about two seconds at 3-ply, and at ``truncated2``
(SR+) or ``truncated3`` (SR++) a rollout each -- minutes.
"""

from __future__ import annotations

import math
from typing import TYPE_CHECKING

from .position import PositionState, parse_position_id

if TYPE_CHECKING:
    from collections.abc import Callable

#: The scores on each axis, nearest the end of the match first.
GRID_AWAYS = (2, 3, 4, 5, 6, 7)

#: The levels a grid is read at, as ``gvformat`` names a cell's.
GRID_LEVELS = ("3ply", "truncated2", "truncated3")


def _r4(x: float) -> float:
    """Four places, rounding half up as the browser's grid does, so the two
    agree to the last digit."""
    return math.floor(float(x) * 1e4 + 0.5) / 1e4


class ScoreGridError(ValueError):
    """A position with no score grid: a checker play, or the cube the taker's."""


def _doubler_state(position_id: str) -> PositionState:
    state = parse_position_id(position_id)
    if state.die1 and state.die2 and not state.force_cube:
        raise ScoreGridError("a score grid is of a cube decision, and this is a checker play")
    if state.cube_owner == "opponent":
        raise ScoreGridError("the cube is the taker's, so there is no double to grid")
    return state


def _action(cube) -> str:
    if cube.should_double:
        return "double_take" if cube.should_take else "double_pass"
    return "no_double" if cube.should_take else "too_good"


def score_grid(
    position_id: str,
    *,
    level: str = "3ply",
    analyzer=None,
    on_cell: Callable[[dict], None] | None = None,
) -> list[dict]:
    """The grid of a cube decision, as a list of 36 cells.

    ``position_id`` is an XGID or an OGID, read as ``analyze_position`` reads
    it; a double already offered is graded from the doubler's side.
    ``analyzer`` is a prebuilt ``BgBotAnalyzer`` at ``level``. ``on_cell`` is
    called with each cell as it is read, for a caller showing progress.
    """
    if level not in GRID_LEVELS:
        raise ValueError(f"a score grid is read at {', '.join(GRID_LEVELS)}, not {level}")
    state = _doubler_state(position_id)
    if analyzer is None:
        from bgsage import BgBotAnalyzer
        analyzer = BgBotAnalyzer(eval_level=level, cubeful=True)
    cells = []
    for away1 in GRID_AWAYS:
        for away2 in GRID_AWAYS:
            if state.cube_value >= away1:
                cell = {"away1": away1, "away2": away2, "dead": True, "action": None,
                        "nd": None, "dt": None, "dp": None, "level": level}
            else:
                cube = analyzer.cube_action(
                    state.board, cube_value=state.cube_value, cube_owner=state.cube_owner,
                    away1=away1, away2=away2, is_crawford=False, jacoby=False, beaver=False)
                cell = {"away1": away1, "away2": away2, "dead": False, "action": _action(cube),
                        "nd": _r4(cube.equity_nd), "dt": _r4(cube.equity_dt),
                        "dp": _r4(cube.equity_dp), "level": level}
            if on_cell is not None:
                on_cell(cell)
            cells.append(cell)
    return cells


_SHORT = {"no_double": "ND", "double_take": "D/T", "double_pass": "D/P", "too_good": "TG"}


def print_score_grid(cells: list[dict]) -> None:
    """The grid as a table: the doubler's score down, the taker's across."""
    level = cells[0]["level"] if cells else ""
    print(f"\nScore grid ({level}): doubler down, taker across")
    print("       " + "".join(f"{a:>2}A    " for a in GRID_AWAYS))
    at = {(c["away1"], c["away2"]): c for c in cells}
    for a1 in GRID_AWAYS:
        row = []
        for a2 in GRID_AWAYS:
            c = at[(a1, a2)]
            row.append(f"{'--' if c['dead'] else _SHORT[c['action']]:<7}")
        print(f"  {a1}A   " + "".join(row))
