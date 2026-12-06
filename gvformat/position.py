# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Nicholas Vlamis

"""One position as a document: what a ``.gvap`` file holds.

A ``.gvap`` is a ``.gvab`` -- same codec, same bytes; the extension says it is
one position rather than a match. The format records matches, so a position is
a game whose plies put the board where it is and then pose the decision:

    games 0..   finished games that carry the score (none at 0-0)
    last game   ply 0   SET_POSITION, the board in the file's absolute frame
                ...     DOUBLE/TAKE pairs that raise the cube to its value
                last    the decision: a roll (action 0-20) or a double (21),
                        each analysis block's reading of it on this ply

The games and doubles ahead of the decision are invented: the format has no
field for a score or a cube, only histories that produce them. A cube raised
but owned by nobody, or a dead cube, cannot be produced, and goes out centred
on 1. This is GammonView's position export (``gva/positiondoc.js`` with
``history``), which a reader recognises by the SET_POSITION ply opening the
last game.

The decision's analysis may carry its score grid and dice maps
(``decisionextras``), and they travel in the file with it.
"""

from __future__ import annotations

import math
import time

from .binary import DICE_TABLE
from .ogid import flip_board

ACTION_DOUBLE = 21
ACTION_TAKE = 22
ACTION_WIN_GAME = 24
ACTION_SET_POSITION = 31

# A game's `winner` is 0 for white; a ply's `color` is 1 for white.
_WINNER_WHITE, _WINNER_BLACK = 0, 1
_PLY_WHITE, _PLY_BLACK = 1, 0


def _p1_to_absolute(board: list[int]) -> list[int]:
    """A 26-entry white-as-mover board in the file's absolute frame."""
    out = [0] * 26
    out[0] = board[25]
    out[25] = -board[0] if board[0] else 0
    for j in range(1, 25):
        out[j] = board[25 - j]
    return out


def dice_action_id(d1: int, d2: int) -> int:
    lo, hi = min(d1, d2), max(d1, d2)
    for i, row in enumerate(DICE_TABLE):
        if row[0] == lo and row[1] == hi:
            return i
    raise ValueError(f"not a legal roll: ({d1}, {d2})")


def _score_games(score_white: int, score_black: int, match_length: int, crawford: bool) -> list[dict]:
    """Finished games that put the score where the position's game starts.

    Their order is what says whether that game is the Crawford game: v2 does
    not store it but derives it, as the first game at whose start one side is
    1-away. So a side 1-away in the Crawford game wins the last of them, and
    one 1-away after it wins the first, leaving the other's win as the
    Crawford game that went by.
    """
    wins = [(_WINNER_WHITE, score_white), (_WINNER_BLACK, score_black)]
    one_away = [w for w, points in wins if match_length and points == match_length - 1]
    if len(one_away) == 1 and (one_away[0] == _WINNER_WHITE) == bool(crawford):
        wins.reverse()
    games = []
    for winner, points in wins:
        if points:
            color = _PLY_WHITE if winner == _WINNER_WHITE else _PLY_BLACK
            games.append({
                "game_index": len(games), "winner": winner, "points_won": points,
                "is_crawford": False, "is_lastgame": False, "first_to_move": color,
                "plies": [{"color": color, "action_id": ACTION_WIN_GAME}],
            })
    return games


def _cube_plies(cube_value: int, owner_color: int | None) -> list[dict]:
    if cube_value <= 1 or owner_color is None:
        return []
    exchanges = round(math.log2(cube_value))
    doubler = 1 - owner_color if exchanges % 2 else owner_color
    plies = []
    for _ in range(exchanges):
        plies.append({"color": doubler, "action_id": ACTION_DOUBLE})
        plies.append({"color": 1 - doubler, "action_id": ACTION_TAKE})
        doubler = 1 - doubler
    return plies


def position_document(
    *,
    board: list[int],
    mover_is_white: bool,
    dice: tuple[int, int] | list[int] | None,
    cube_value: int = 1,
    cube_owner: str = "centered",
    match_length: int = 0,
    away1: int = 0,
    away2: int = 0,
    crawford: bool = False,
    jacoby: bool = True,
    beaver: bool = True,
    blocks: list[dict] | None = None,
    moves: list[dict] | None = None,
    history: bool = True,
    timestamp: int | None = None,
    player_white: str = "",
    player_black: str = "",
    event: str = "",
    site: str = "",
) -> dict:
    """The document of one position, ready for ``write_gvab``.

    The position is the decision's, from the side deciding: ``board`` in that
    side's perspective (own checkers positive, index 25 their bar), ``dice``
    for a checker play or None for a cube decision, ``cube_owner``
    ("centered", "player", "opponent") relative to them, ``away1`` theirs.
    ``blocks`` are ``{"info": ..., "analysis": ...}`` pairs, primary first,
    each analysis the decision's as a match ply's would be; ``moves`` the play
    made from the position, when one was (a position lifted from a match).

    ``history`` invents the games and doubles that carry the score and the
    cube. A file needs them; a copy stored beside the position's own id (a
    saved position's) does not, and is the board alone.
    """
    p1 = list(board) if mover_is_white else flip_board(board)
    color = _PLY_WHITE if mover_is_white else _PLY_BLACK
    if match_length:
        mine, theirs = match_length - away1, match_length - away2
        score_white, score_black = (mine, theirs) if mover_is_white else (theirs, mine)
    else:
        score_white = score_black = 0
    owner_color = {"player": color, "opponent": 1 - color}.get(cube_owner)

    plies = [{"color": color, "action_id": ACTION_SET_POSITION, "set_position": _p1_to_absolute(p1)}]
    if history:
        plies += _cube_plies(cube_value, owner_color)
    if dice:
        lo, hi = sorted(dice)
        decision = {"color": color, "action_id": dice_action_id(lo, hi), "d1": lo, "d2": hi,
                    "moves": list(moves or [])}
    else:
        decision = {"color": color, "action_id": ACTION_DOUBLE}
    infos = []
    for k, block in enumerate(blocks or []):
        infos.append(block.get("info") or {})
        decision.setdefault("analyses", []).append({**block["analysis"], "analysis_index": k})
    plies.append(decision)

    games = _score_games(score_white, score_black, match_length, crawford) if history else []
    doc = {
        "match_length": match_length,
        "player_white": player_white, "player_black": player_black,
        "white_score": score_white, "black_score": score_black,
        "crawford": match_length > 0,
        "jacoby": not match_length and jacoby is not False,
        "beaver": not match_length and beaver is not False,
        "raccoon": False, "result": 0, "source": 0,
        "timestamp": int(time.time()) if timestamp is None else timestamp,
        "event": event, "site": site,
        "games": games + [{
            "game_index": len(games), "points_won": 0,
            "is_crawford": bool(crawford), "is_lastgame": False,
            "first_to_move": color, "plies": plies,
        }],
    }
    if infos:
        doc["analyses_info"] = infos
    return doc


# --- reading one back ---------------------------------------------------------


def is_position_document(doc: dict) -> bool:
    """Whether ``doc`` is one position rather than a match: its last game opens
    on a SET_POSITION ply. A match starts from the opening position and never
    says so; everything ahead of that ply in a position file is invented."""
    games = doc.get("games") or []
    plies = (games[-1].get("plies") or []) if games else []
    return bool(plies) and plies[0].get("action_id") == ACTION_SET_POSITION


def decision_ply_at(doc: dict) -> tuple[int, int] | None:
    """Where a position document's decision is, ``(game, ply)``: its last ply,
    when that is a roll or a double. None for a match, and for a position
    posing nothing (a board alone, or one whose last ply is an invented take).
    """
    if not is_position_document(doc):
        return None
    gi = len(doc["games"]) - 1
    plies = doc["games"][gi]["plies"]
    pi = len(plies) - 1
    return (gi, pi) if plies[pi].get("action_id", 99) <= ACTION_DOUBLE else None


def decision_of(doc: dict) -> dict | None:
    """The decision ply of a position document, or None."""
    at = decision_ply_at(doc)
    return doc["games"][at[0]]["plies"][at[1]] if at else None


def document_position(doc: dict) -> dict | None:
    """The position a document read back poses, in ``position_document``'s
    terms: ``board``, ``mover_is_white``, ``dice``, ``cube_value``,
    ``cube_owner``, ``match_length``, ``away1``, ``away2``, ``crawford``,
    ``jacoby``, ``beaver`` and ``moves``. None when it poses none.

    Read from the position the reader derived before the decision, which is a
    turn's middle (``IB``) rather than the decision it was written from: the
    decision is the ply's own action, a double (a cube decision, no dice) or a
    roll (low die first; the order is not kept). The money rules are the
    document's, false at a match score.
    """
    from .ogid import parse_ogid

    ply = decision_of(doc)
    if ply is None or not ply.get("ogid_before"):
        return None
    s = parse_ogid(ply["ogid_before"])
    cube = ply["action_id"] == ACTION_DOUBLE
    money = not doc.get("match_length")
    lo, hi = DICE_TABLE[ply["action_id"]][:2] if not cube else (0, 0)
    return {
        "board": list(s.board), "mover_is_white": s.mover_is_white,
        "dice": None if cube else [lo, hi],
        "cube_value": s.cube_value, "cube_owner": s.cube_owner,
        "match_length": s.match_length, "away1": s.away1, "away2": s.away2,
        "crawford": s.crawford,
        "jacoby": money and bool(doc.get("jacoby")), "beaver": money and bool(doc.get("beaver")),
        "moves": [] if cube else list(ply.get("moves") or []),
    }
