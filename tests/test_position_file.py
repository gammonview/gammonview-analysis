# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Nicholas Vlamis

"""A position as a ``.gvap``: ``gvformat.position`` and ``gvan-position --out``.

  1. **The file poses the position.** A document built from a parsed id, written
     and read back, derives -- at its decision ply -- the board, cube, score
     and side the id gave: a cube decision at a match score with the cube
     owned, a pending double (graded from the doubler), a money checker play,
     an XGID. The roll comes back low die first, as a match ply's does.
  2. **The grid is the decision's own at its own score.** ``score_grid``'s cell
     at the position's score names the action ``analyze_position`` reads, and
     a cell whose cube already wins the doubler the match is dead.
  3. **A file keeps what it was given.** ``position_file`` with a grid and dice
     maps writes a file that reads back with every one of them where it was:
     the grid and both cube maps (and the market count) on a cube decision,
     the replies on the play they answer at a checker play.
  4. **A checker play has no grid**, nor does the taker's cube.

Requires the bgsage engine (the ``[engine]`` extra).

Run directly:
    uv run python tests/test_position_file.py   (exit 0 = all passed)
"""

from __future__ import annotations

import sys
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_REPO_ROOT))

from gvanalysis.position import analyze_position, parse_position_id, position_file  # noqa: E402
from gvanalysis.scoregrid import GRID_AWAYS, ScoreGridError, score_grid  # noqa: E402
from gvformat import read_gvab, write_gvab  # noqa: E402
from gvformat.position import decision_of, position_document  # noqa: E402

_checks = 0
_failures: list[str] = []

#: A 9-point match, White to double 4-away against 6-away (field 5 names
#: who acted last).
CUBE_MATCH = "ccccchiijjjllnn:33444566688ddoo:N0N::B:C:5:3:9:0"
#: Money, Black owning a 2-cube and White on roll -- so not White's to double.
CUBE_THEIRS = "3cccccehhhjjjjj:1666677888dddlo:B1N::B:C:0:0:0:0"
#: The same match board with a 2-cube White owns, and with a double pending.
CUBE_OWNED = "ccccchiijjjllnn:33444566688ddoo:W1N::B:C:5:3:9:0"
CUBE_PENDING = "ccccchiijjjllnn:33444566688ddoo:N0O::B:D:5:3:9:0"
CHECKER_MONEY = "cceeeehhjjjkkkm:1123344666ggllo:N0N:43:B:R:0:0:0:0"
XGID = "XGID=-b----E-C---eE---c-e----B-:1:1:1:00:3:1:0:7:10"


def check(cond: bool, label: str) -> None:
    global _checks
    _checks += 1
    if not cond:
        _failures.append(label)
        print(f"   FAIL: {label}")
    else:
        print(f"   ok:   {label}")


def _poses(position_id: str) -> None:
    want = parse_position_id(position_id)
    checker = bool(want.die1 and want.die2) and not want.force_cube
    doc = position_document(
        board=want.board, mover_is_white=want.mover_is_white,
        dice=(want.die1, want.die2) if checker else None,
        cube_value=want.cube_value, cube_owner=want.cube_owner, match_length=want.match_length,
        away1=want.away1, away2=want.away2, crawford=want.is_crawford)
    back = read_gvab(write_gvab(doc))
    ply = decision_of(back)
    got = parse_position_id(ply["ogid_before"])
    same = (got.board == want.board and got.mover_is_white == want.mover_is_white
            and got.cube_value == want.cube_value and got.cube_owner == want.cube_owner
            and (got.away1, got.away2) == (want.away1, want.away2)
            and back["match_length"] == want.match_length
            # Roll order is not kept: a ply's roll is the ascending pair.
            and sorted((got.die1, got.die2)) == (sorted((want.die1, want.die2)) if checker else [0, 0]))
    check(same, f"the file poses {position_id}")


def main() -> int:
    print("\n1. The file poses the position")
    for pid in (CUBE_MATCH, CUBE_OWNED, CUBE_PENDING, CHECKER_MONEY, XGID):
        _poses(pid)

    print("\n2. The grid is the decision's own at its own score")
    cells = score_grid(CUBE_MATCH)
    check(len(cells) == 36 and {(c["away1"], c["away2"]) for c in cells}
          == {(a, b) for a in GRID_AWAYS for b in GRID_AWAYS}, "36 cells, one per score")
    cube = analyze_position(CUBE_MATCH)["cube"]
    own = next(c for c in cells if (c["away1"], c["away2"]) == (4, 6))
    named = ("double_" + ("take" if cube["correct_response"] == "take" else "pass")
             if cube["correct_action"] == "double"
             else "no_double" if cube["correct_response"] == "take" else "too_good")
    check(own["action"] == named and abs(own["nd"] - cube["no_double_equity"]) < 1e-3,
          f"the 4A-6A cell is the analysis: {own['action']}")
    owned = score_grid(CUBE_OWNED)
    check(all(c["dead"] == (c["away1"] == 2) for c in owned), "a 2-cube is dead for a 2-away doubler, only")

    print("\n3. A file keeps what it was given")
    doc, _ = position_file(CUBE_MATCH, grid_level="3ply", dice_level="2ply")
    a = decision_of(read_gvab(write_gvab(doc)))["analysis"]
    check(len(a.get("score_grid") or []) == 36, "the grid comes back")
    check(a.get("dice_map", {}).get("roller") == "mover" and a["dice_map"]["market"] is not None,
          "the cube map comes back with its market count")
    check(a.get("dice_map_doubled", {}).get("doubled") is True, "the after-take map comes back")
    doc, result = position_file(CHECKER_MONEY, dice_level="2ply")
    a = decision_of(read_gvab(write_gvab(doc)))["analysis"]
    check("dice_map" in a["alternatives"][0] and all("dice_map" not in x for x in a["alternatives"][1:]),
          "the replies sit on the best play")
    second = result["alternatives"][1]["notation"]
    doc, _ = position_file(CHECKER_MONEY, dice_level="2ply", play=second)
    a = decision_of(read_gvab(write_gvab(doc)))["analysis"]
    check(["dice_map" in x for x in a["alternatives"][:2]] == [False, True],
          f"and on the play named: {second}")

    print("\n4. A checker play has no grid, nor the taker's cube")
    for pid in (CHECKER_MONEY, CUBE_THEIRS):
        try:
            score_grid(pid)
        except ScoreGridError:
            check(True, f"no grid: {pid}")
        else:
            check(False, f"no grid: {pid} (none raised)")

    print(f"\n{_checks - len(_failures)}/{_checks} checks passed.")
    if _failures:
        print("FAILURES:")
        for f in _failures:
            print(f"  - {f}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
