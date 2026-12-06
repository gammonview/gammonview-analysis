# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Nicholas Vlamis

"""``gvformat.position``: one position as a document, and back.

  1. **A file poses what it was given.** Each case of ``position_cases``,
     written and read back, poses its own position: board, side, roll (low die
     first), cube, score, Crawford game and money rules.
  2. **The Crawford game survives.** v2 derives it from the games before, so
     the invented ones are ordered to say it: in the Crawford game and after
     it, for either side.
  3. **A stored copy is the board alone**: no invented games or doubles, and so
     no score or cube of its own.
  4. **A match is not a position, and a board alone poses nothing.**

The JavaScript builder is held to the same cases by
``gvformat-js/test/test-position.js``. No engine needed.

Run directly:
    uv run python tests/test_position.py   (exit 0 = all passed)
"""

from __future__ import annotations

import sys
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_REPO_ROOT))
sys.path.insert(0, str(_REPO_ROOT / "tests"))

import position_cases as C  # noqa: E402
from gvformat import read_gvab, write_gvab  # noqa: E402
from gvformat.position import (  # noqa: E402
    decision_ply_at, document_position, is_position_document, position_document,
)

_checks = 0
_failures: list[str] = []


def check(cond: bool, label: str) -> None:
    global _checks
    _checks += 1
    if not cond:
        _failures.append(label)
        print(f"   FAIL: {label}")
    else:
        print(f"   ok:   {label}")


def main() -> int:
    cases = C.all_cases()
    print("\n1. A file poses what it was given")
    for name, args in cases.items():
        if args.get("history") is False:
            continue
        got = document_position(read_gvab(write_gvab(position_document(**args))))
        money = not args["match_length"]
        want = {
            "board": args["board"], "mover_is_white": args["mover_is_white"],
            "dice": sorted(args["dice"]) if args["dice"] else None,
            "cube_value": args["cube_value"], "cube_owner": args["cube_owner"],
            "match_length": args["match_length"], "away1": args["away1"], "away2": args["away2"],
            "crawford": args["crawford"],
            "jacoby": money and args.get("jacoby", True), "beaver": money and args.get("beaver", True),
            "moves": args.get("moves") or [],
        }
        check(got == want, name)

    print("\n2. The Crawford game survives")
    for name in ("checker-crawford", "checker-crawford-black",
                 "checker-post-crawford-white", "checker-post-crawford-black"):
        doc = read_gvab(write_gvab(position_document(**cases[name])))
        check(doc["games"][-1]["is_crawford"] == cases[name]["crawford"], name)

    print("\n3. A stored copy is the board alone")
    doc = read_gvab(write_gvab(position_document(**cases["cube-stored"])))
    got = document_position(doc)
    check(len(doc["games"]) == 1 and len(doc["games"][0]["plies"]) == 2, "one game, the board and the decision")
    check(got["board"] == cases["cube-stored"]["board"] and got["cube_value"] == 1
          and got["away1"] == got["away2"] == got["match_length"], "the board, no cube, no score")

    print("\n4. A match is not a position, and a board alone poses nothing")
    match = {"games": [{"plies": [{"action_id": 3, "color": 1}]}]}
    check(not is_position_document(match) and decision_ply_at(match) is None, "a match")
    board = position_document(**cases["cube-match"])
    board["games"][-1]["plies"].pop()
    check(is_position_document(board) and decision_ply_at(board) is None, "a board alone")

    print(f"\n{_checks - len(_failures)}/{_checks} checks passed.")
    if _failures:
        print("FAILURES:")
        for f in _failures:
            print(f"  - {f}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
