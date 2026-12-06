# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Nicholas Vlamis

"""Positions for ``gvformat.position``, shared by ``test_position.py`` and by
``gen_position_fixtures.py``, which pins what the Python builder makes of each
so that ``gvformat-js/test/test-position.js`` can hold the JavaScript one to
the same document, the same bytes and the same reading back.

Each case is ``position_document``'s arguments. The positions come from OGIDs,
read as the analyser reads them (a double already offered from the doubler's
side); the blocks carry a score grid and dice maps, so a file with them is
pinned too. Nothing here needs the engine.
"""

from __future__ import annotations

import copy

import ogxm2_annos_cases as A
from gvformat.ogid import parse_ogid


def _args(ogid: str, **extra) -> dict:
    s = parse_ogid(ogid)
    if s.game_state == "D":
        s = s.flipped()
    cube = s.is_cube_decision or not (s.die1 and s.die2)
    out = {
        "board": list(s.board), "mover_is_white": s.mover_is_white,
        "dice": None if cube else [s.die1, s.die2],
        "cube_value": s.cube_value, "cube_owner": s.cube_owner,
        "match_length": s.match_length, "away1": s.away1, "away2": s.away2,
        "crawford": s.crawford, "timestamp": 1764950400,
    }
    out.update(extra)
    return out


CUBE_MATCH = "ccccchiijjjllnn:33444566688ddoo:N0N::B:C:5:3:9:0"
CUBE_OWNED = "ccccchiijjjllnn:33444566688ddoo:W1N::B:C:5:3:9:0"
CUBE_THEIRS = "ccccchiijjjllnn:33444566688ddoo:B2N::B:C:5:3:9:0"
CUBE_PENDING = "ccccchiijjjllnn:33444566688ddoo:N0O::B:D:5:3:9:0"
CUBE_MONEY = "3cccccehhhjjjjj:1666677888dddlo:N0N::W:C:0:0:0:0"
CHECKER_MATCH = "8cccehjjjllllnn:1112233:N0N:33:B:R:3:2:7:0"
CHECKER_CRAWFORD = "cceeeehhjjjkkkm:1123344666ggllo:N0N:43:B:R:6:2:7C:0"
#: 1-away after the Crawford game, White and then Black the side 1-away.
CHECKER_POST_WHITE = "cceeeehhjjjkkkm:1123344666ggllo:N0N:43:B:R:6:2:7L:0"
CHECKER_POST_BLACK = "cceeeehhjjjkkkm:1123344666ggllo:N0N:43:B:R:2:6:7L:0"
CHECKER_CRAWFORD_BLACK = "cceeeehhjjjkkkm:1123344666ggllo:N0N:43:B:R:2:6:7C:0"
CHECKER_BLACK = "cceeeehhjjjkkkm:1123344666ggllo:N0N:43:W:R:0:0:0:0"

_CUBE_ANALYSIS = {"correct_action": "double", "no_double_equity": 0.5, "double_take_equity": 1.2,
                  "double_pass_equity": 1.0, "eval_level": "3ply", "equity_loss": 0, "ply": 3,
                  "decision": False}
_PLAYS = [[{"from": 12, "pips": 3}, {"from": 12, "pips": 3}, {"from": 12, "pips": 3}, {"from": 17, "pips": 3}],
          [{"from": 8, "pips": 3}, {"from": 12, "pips": 3}, {"from": 12, "pips": 3}, {"from": 17, "pips": 3}]]


def _info(model: str) -> dict:
    return {"eval_level": "3ply", "ply": 3, "model_id": model, "timestamp": 1764950400}


def all_cases() -> dict[str, dict]:
    cube = copy.deepcopy(_CUBE_ANALYSIS)
    cube.update(score_grid=A._grid("truncated2"), dice_map=A._dice_map("mover", market=True),
                dice_map_doubled=A._dice_map("mover", doubled=True))
    checker = {"best_equity": 0.1, "equity_loss": 0, "ply": 3, "decision": False, "alternatives": [
        {"move": _PLAYS[0], "equity": 0.1, "eval_level": "3ply", "is_played": False,
         "dice_map": A._dice_map("opponent", ply=3, marks=True)},
        {"move": _PLAYS[1], "equity": 0.0, "eval_level": "3ply", "is_played": False}]}
    return {
        "cube-match": _args(CUBE_MATCH),
        "cube-owned": _args(CUBE_OWNED),
        "cube-theirs": _args(CUBE_THEIRS),
        "cube-pending": _args(CUBE_PENDING),
        "cube-money-rules": _args(CUBE_MONEY, jacoby=False, beaver=True),
        "cube-stored": _args(CUBE_OWNED, history=False),
        "checker-played": _args(CHECKER_MATCH, moves=_PLAYS[1], player_white="Ann", player_black="Bo",
                                event="An event", site="A site"),
        "checker-crawford": _args(CHECKER_CRAWFORD),
        "checker-black": _args(CHECKER_BLACK),
        "checker-crawford-black": _args(CHECKER_CRAWFORD_BLACK),
        "checker-post-crawford-white": _args(CHECKER_POST_WHITE),
        "checker-post-crawford-black": _args(CHECKER_POST_BLACK),
        "cube-with-reads": _args(CUBE_OWNED, blocks=[
            {"info": _info("XG"), "analysis": copy.deepcopy(_CUBE_ANALYSIS)},
            {"info": _info("bgsage"), "analysis": cube}]),
        "checker-with-reads": _args(CHECKER_MATCH, blocks=[{"info": _info("bgsage"), "analysis": checker}]),
    }


FIXTURES = A.FIXTURES.parent / "position"
