# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Nicholas Vlamis

"""Analyze a backgammon position from an XGID or OGID string.

Usage:
    uv run gvan-position "XGID=-b----E-C---eE---c-e----B-:0:0:1:31:0:0:0:0"
    uv run gvan-position "11ccccchhhjjjjj:66666888dddddoo:N0N:13:B:R:0:0:0:0"
    uv run gvan-position "<id>" --level 3ply
    uv run gvan-position "<id>" --dice [--play "13/7 8/7"] [--after-take]
    uv run gvan-position "<id>" --grid [truncated2]
    uv run gvan-position "<id>" --out position.gvap [--grid] [--dice]

Which format was given is detected from the string itself (an explicit
``XGID=``/``OGID=`` label wins); see ``gvformat.ogid.looks_like_ogid``.

``analyze_position`` is the library entry point behind that CLI, and the one a
server calls: it returns the analysis as an OGXM-shaped dict rather than
printing it. A single position is fast enough to answer in the request itself
(~0.07s at 3ply, ~1.2s worst case at 4ply), which is why there is no job queue
here as there is for a whole match.
"""

from __future__ import annotations

import argparse
import re
import time
from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable

from gvformat.export import (
    _build_alternatives,
    _normalize_eval_level,
    _probs_to_eval,
)
from gvformat.ogid import flip_board, looks_like_ogid, parse_ogid
from .progress import ProgressBar


# --- XGID parser (standalone, no bgsage dependency) -------------------------


@dataclass
class PositionState:
    """A position to analyze, in the on-roll player's perspective."""

    board: list[int]
    die1: int
    die2: int
    cube_value: int
    cube_owner: str   # "centered", "player", or "opponent"
    away1: int        # 0 = money game
    away2: int
    is_crawford: bool
    #: True to analyze the cube even when dice are set (OGID cube states).
    force_cube: bool = False
    #: Whether the on-roll player is White. The board above is in the mover's
    #: perspective either way; this is what maps a move back to the absolute
    #: point numbering the OGXM step form (and every consumer of it) uses.
    mover_is_white: bool = True
    #: The money-game Jacoby rule, when the id says: an XGID's rules field
    #: does at money, an OGID never does (None). Always None at a match score.
    jacoby: bool | None = None
    #: Whether beavers are allowed, the other half of that field; None in the
    #: same cases.
    beaver: bool | None = None
    #: The match's length, 0 for money: what puts ``away1``/``away2`` back into
    #: a score, for a file that states one.
    match_length: int = 0


#: Back-compat alias -- this was XGID-only before OGID input was added.
XGIDState = PositionState


def parse_xgid(xgid: str) -> PositionState:
    """Parse an XGID into the mover-perspective state bgsage analyses.

    The XGID is eXtreme Gammon's, specified in its own help ("XGID", eXtreme
    Gammon 2 Help rev. 1.01, 2011, pp. 145-146) as ten colon-separated fields:

      1. Position   26 chars: the top player's bar, points 1-24 from the
                    bottom player's side, the bottom player's bar. '-' empty,
                    'A'-'P' 1-16 bottom-player checkers, 'a'-'p' top-player.
      2. Cube       the cube is 2**value.
      3. Cube pos.  1 bottom player owns it, 0 centred, -1 top player.
      4. Turn       1 the bottom player's turn, -1 the top player's.
      5. Dice       "00" to roll or double, "D" doubled (take or drop), "B"
                    beavered, "R" raccooned, or the two dice ("35").
      6. Score 1    the bottom player's.
      7. Score 2    the top player's.
      8. Crawford, Jacoby
                    "Match play: 1 means the current game is Crawford, 0 means
                    the current game is not played with the Crawford rule.
                    Unlimited games: the value is a Jacoby+2xBeaver" --
                    0 none, 1 Jacoby, 2 beaver, 3 both.
      9. Match length  0 for unlimited games (money).
     10. Max cube   2**value.

    (GNU Backgammon's ``SetXGID`` reads field 8 the same way.) Field 10 is
    optional here, as it is in ids found in the wild.
    """
    s = xgid.strip()
    if s.upper().startswith("XGID="):
        s = s[5:]

    parts = s.split(":")
    if len(parts) < 9:
        raise ValueError(f"XGID needs at least 9 fields, got {len(parts)}: {xgid!r}")

    board_str = parts[0]
    if len(board_str) != 26:
        raise ValueError(f"XGID board must be 26 chars, got {len(board_str)}: {board_str!r}")

    board = [0] * 26
    for i, ch in enumerate(board_str):
        if ch == "-":
            board[i] = 0
        elif "A" <= ch <= "O":
            board[i] = ord(ch) - ord("A") + 1
        elif "a" <= ch <= "o":
            board[i] = -(ord(ch) - ord("a") + 1)
        else:
            raise ValueError(f"Invalid XGID character {ch!r} at position {i}")
    board[0] = abs(board[0])
    board[25] = abs(board[25])

    cube_value = 1 << int(parts[1])  # log2 encoding: 0→1, 1→2, 2→4 …
    cube_position = int(parts[2])
    turn = int(parts[3])

    # An XGID names no colours: it has a "player 1" and a "player 2". The
    # 26-point board is written in PLAYER 1's perspective -- index 1 is player
    # 1's ace point, index 25 their bar, index 0 the opponent's, uppercase
    # their checkers -- and that frame does NOT depend on the turn. Field 4
    # says only who is ON ROLL: +1 player 1, -1 player 2.
    #
    # Reading it as a perspective marker instead ("the board is written from
    # the on-roll player's side") is true only when it is +1, and it is the bug
    # this parser shared with gammonview's board.js: every -1 id was analyzed
    # for the wrong player, from the wrong side of the board.
    mover_is_white = turn != -1

    # Cube: +1 means player 1 owns it, and we read player 1 as White (the same
    # choice board.js makes, so an id survives a round trip through either).
    if cube_position == 0:
        cube_owner = "centered"
    elif (cube_position > 0) == mover_is_white:
        cube_owner = "player"
    else:
        cube_owner = "opponent"

    dice_str = parts[4]
    die1 = int(dice_str[0]) if dice_str and dice_str[0].isdigit() else 0
    die2 = int(dice_str[1]) if len(dice_str) > 1 and dice_str[1].isdigit() else 0

    match_len = int(parts[8]) if parts[8].lstrip("-").isdigit() else 0
    # Field 8 is two fields in one (see the docstring): the Crawford flag in a
    # match, Jacoby + 2 x Beaver at money -- so a money "1" is the Jacoby rule,
    # not a Crawford game money cannot have.
    rules = int(parts[7]) if parts[7].isdigit() else 0
    is_crawford = match_len > 0 and rules == 1
    jacoby = bool(rules & 1) if match_len <= 0 else None
    beaver = bool(rules & 2) if match_len <= 0 else None

    if match_len > 0:
        # Scores are written player 1 (White) first; `away1` is the MOVER's.
        score_a, score_b = int(parts[5]), int(parts[6])
        if mover_is_white:
            away1, away2 = match_len - score_a, match_len - score_b
        else:
            away1, away2 = match_len - score_b, match_len - score_a
    else:
        away1 = away2 = 0

    # `board` above is player 1's perspective. bgsage wants the MOVER's, and
    # player 1 is the mover only when the turn field is +1 -- so a -1 id has to
    # be flipped before it is analyzed. Without this the engine is handed the
    # opponent's board and told to play the dice on it.
    if not mover_is_white:
        board = flip_board(board)

    return PositionState(
        board, die1, die2, cube_value, cube_owner, away1, away2, is_crawford,
        mover_is_white=mover_is_white, jacoby=jacoby, beaver=beaver,
        match_length=max(match_len, 0),
    )


# --- OGID adapter ------------------------------------------------------------

def state_from_ogid(ogid: str) -> PositionState:
    """Parse an OGID into the same analyzable state an XGID produces.

    ``gvformat.parse_ogid`` already hands back a mover-perspective board and
    mover-relative cube owner; the work here is picking *which* decision the
    position poses, mirroring ``normalizeForAnalysis`` in gammonview's
    ``ogid.js``:

      - a cube state (C/D/A/P) is always a cube decision, evaluated from the
        doubler's side. ``color`` records whoever acted, so the doubler is
        normally the on-roll player -- except for a *pending* double ("D"),
        where the action that produced the position was the double itself, so
        the doubler is ``color`` and the board has to be flipped onto them.
      - otherwise two dice mean a checker play.

    A dead cube (owner "D") has no doubling decision; it is analyzed as a
    centered cube so the checker play still evaluates, since bgsage derives
    cube deadness from the score anyway.
    """
    state = parse_ogid(ogid)
    force_cube = state.is_cube_decision
    if state.game_state == "D":
        state = state.flipped()

    cube_owner = state.cube_owner
    if cube_owner == "dead":
        cube_owner = "centered"

    die1, die2 = (0, 0) if force_cube else (state.die1, state.die2)

    return PositionState(
        board=state.board,
        die1=die1,
        die2=die2,
        cube_value=state.cube_value,
        cube_owner=cube_owner,
        away1=state.away1,
        away2=state.away2,
        is_crawford=state.crawford,
        force_cube=force_cube,
        mover_is_white=state.mover_is_white,
        match_length=state.match_length,
    )


def parse_position_id(text: str) -> PositionState:
    """Parse either an XGID or an OGID, detecting which was given."""
    return state_from_ogid(text) if looks_like_ogid(text) else parse_xgid(text)


# --- Analysis ----------------------------------------------------------------

#: Eval levels a caller may name -- closed rather than open-ended, so an
#: unknown string fails here instead of inside bgsage's analyzer constructor.
#: A *server* must narrow this further: "rollout" is minutes of work, fine for
#: a CLI run deliberately, wrong for a request someone is waiting on. The
#: truncated rollouts are the ones that stay interactive -- 360 trials, ~0.7s
#: (truncated2) and ~2.1s (truncated3) for a checker play on an M-series Mac --
#: which is why they sit on this side of that line.
EVAL_LEVELS = ("1ply", "2ply", "3ply", "4ply",
               "truncated1", "truncated2", "truncated3", "rollout")

#: How many ranked moves to return. The OGXM alternatives cap, which is also
#: well past what any panel shows -- a bear-in roll can have 99 legal plays.
MAX_ALTERNATIVES = 50


#: Levels that run trials, and so have progress worth reporting. Anything
#: full-width finishes before a bar could draw twice.
ROLLOUT_LEVELS = ("truncated1", "truncated2", "truncated3", "rollout")


def _checker_play_params() -> frozenset:
    """Parameter names this bgsage's ``checker_play`` accepts."""
    import inspect
    from bgsage import BgBotAnalyzer
    return frozenset(inspect.signature(BgBotAnalyzer.checker_play).parameters)


def analyze_position(
    position_id: str,
    *,
    level: str = "3ply",
    max_alternatives: int = MAX_ALTERNATIVES,
    analyzer=None,
    on_progress: "Callable[[int, int, str], None] | None" = None,
    jacoby: bool | None = None,
    beaver: bool | None = None,
) -> dict:
    """Analyze one position and return the result as an OGXM-shaped dict.

    ``position_id`` is an XGID or an OGID (detected; see ``parse_position_id``).
    Which decision gets analyzed is the position's own, not the caller's
    choice: an OGID in a cube state is a cube decision, a position with dice is
    a checker play, and a position with neither is a cube decision too (that is
    what "no dice yet" means). This mirrors ``normalizeForAnalysis`` in
    gammonview's ``ogid.js``, so client and server agree on what was asked
    without the question having to travel over the wire.

    The returned ``alternatives`` / ``cube`` objects use the OGXM analysis
    vocabulary -- structured ``move`` steps, named ``eval`` objects, the same
    ``no_double_equity``/``double_take_equity``/``double_pass_equity`` triple a
    stored cube analysis carries -- so a viewer already rendering match
    analysis can render these with the same code.

    ``analyzer`` lets a caller pass a prebuilt ``BgBotAnalyzer`` (constructing
    one costs ~40ms, worth reusing across requests); it must have been built at
    ``level``, which is reported back as ``eval_level``.

    ``jacoby`` is the money-game rule the position is played under: gammons
    and backgammons count single while the cube is centred. Left as ``None``
    it is the id's own: a money XGID states it in its rules field, and an OGID,
    which cannot, is read under the rule (bgsage's own default). A bool
    overrides the id. It means nothing at a match score, where bgsage ignores
    it, and the reply's ``jacoby`` reports the rule actually applied -- so it
    is ``False`` for every match position.

    ``beaver`` is the same for beavers: whether a player doubled may redouble
    at once and keep the cube. Left as ``None`` it is the XGID's own beaver bit,
    and allowed for an OGID (bgsage's default). Allowed, a wrong double --
    double/take below zero -- is answered with a beaver, and the cube's
    ``double_take_equity`` is that beaver's (twice the take's), with
    ``is_beaver`` set. The reply's ``beaver`` is the rule applied, ``False`` at
    a match score.

    ``on_progress(completed, total, phase)`` reports a rollout's progress; it is
    never called at the full-width levels, which return too fast to report.
    ``phase`` is ``"trials"`` for the planned work and ``"finalizing"`` for the
    tail where bgsage promotes moves its filter dropped and rolls them out one
    at a time. The two phases need separate reporting because the trial
    denominator is fixed before any promotion is known, so bgsage deliberately
    counts *past* its own total there; each promotion's own 0 -> n_trials arc
    arrives on the finalizing phase instead. Treat a ``"finalizing"`` call as
    "restart the bar", not "continue it".
    """
    if level not in EVAL_LEVELS:
        raise ValueError(f"level must be one of {list(EVAL_LEVELS)}, got {level!r}")

    state = parse_position_id(position_id)
    is_checker = bool(state.die1 and state.die2) and not state.force_cube

    if analyzer is None:
        from bgsage import BgBotAnalyzer
        analyzer = BgBotAnalyzer(eval_level=level, cubeful=True)

    match_kwargs = dict(
        cube_value=state.cube_value,
        cube_owner=state.cube_owner,
        away1=state.away1,
        away2=state.away2,
        is_crawford=state.is_crawford,
    )
    money = not state.away1 and not state.away2
    if jacoby is None:
        jacoby = state.jacoby if state.jacoby is not None else True
    if beaver is None:
        beaver = state.beaver if state.beaver is not None else True
    match_kwargs["jacoby"] = jacoby
    match_kwargs["beaver"] = beaver

    started = time.perf_counter()
    result: dict = {
        "position_id": position_id.strip(),
        "kind": "checker" if is_checker else "cube",
        "eval_level": level,
        "mover_is_white": state.mover_is_white,
        "cube_value": state.cube_value,
        "cube_owner": state.cube_owner,
        "away1": state.away1,
        "away2": state.away2,
        "is_crawford": state.is_crawford,
        "jacoby": bool(jacoby) and money,
        "beaver": bool(beaver) and money,
        "dice": [state.die1, state.die2] if is_checker else None,
    }

    progress_kwargs: dict = {}
    if on_progress is not None and level in ROLLOUT_LEVELS:
        progress_kwargs["progress_callback"] = (
            lambda done, total, partial=None: on_progress(done, total, "trials"))

    if is_checker:
        # finalize_progress arrived in bgsage 2.0; an older engine rolls out
        # the same moves, just without saying so.
        if progress_kwargs and "finalize_progress" in _checker_play_params():
            progress_kwargs["finalize_progress"] = (
                lambda done, total: on_progress(done, total, "finalizing"))
        played = analyzer.checker_play(
            state.board, state.die1, state.die2,
            **match_kwargs, **progress_kwargs)
        result["alternatives"] = _alternatives(
            state, played.moves[:max_alternatives])
    elif level == "rollout" and hasattr(analyzer, "set_seed"):
        # A full rollout of a cube decision runs until the decision is settled
        # (`cubesettle`): one 1296-game rollout leaves most doubles open.
        from .cubesettle import settled_cube_action

        run = settled_cube_action(
            analyzer, state.board, **match_kwargs,
            on_progress=(None if on_progress is None
                         else lambda done, total: on_progress(done, total, "trials")))
        cube = _cube(run.action)
        cube["games"] = run.games
        cube["settled"] = run.settled
        if run.double_gap_se is not None:
            cube["double_gap_se"] = round(float(run.double_gap_se), 4)
        result["cube"] = cube
    else:
        result["cube"] = _cube(analyzer.cube_action(
            state.board, **match_kwargs, **progress_kwargs))

    result["elapsed"] = round(time.perf_counter() - started, 3)
    return result


# --- A position file ---------------------------------------------------------


def _level_ply(level: str | None) -> int:
    """The search depth a level names, for the format's ``ply``: 3 for 3ply
    and for truncated3 alike, 0 for a full rollout."""
    m = re.fullmatch(r"(?:truncated)?(\d+)(?:ply)?", level or "")
    return int(m.group(1)) if m else 0


def analysis_block(result: dict) -> dict:
    """An ``analyze_position`` result as the ``{info, analysis}`` block a
    position document carries: the decision as a match ply's analysis would
    hold it, nothing played and nothing counted against anyone."""
    from .match import DISPLAY_NAME, engine_build, model_id

    level = result["eval_level"]
    if result["kind"] == "cube":
        cube = result["cube"]
        analysis = {
            "correct_action": cube["correct_action"],
            "no_double_equity": cube["no_double_equity"],
            "double_take_equity": cube["double_take_equity"],
            "double_pass_equity": cube["double_pass_equity"],
            "eval": cube["eval"], "eval_level": level,
            "equity_loss": 0, "ply": _level_ply(level), "decision": False,
        }
    else:
        alternatives = [{"move": a["move"], "equity": a["equity"], "eval": a["eval"],
                         "eval_level": a.get("eval_level") or level, "is_played": False}
                        for a in result["alternatives"]]
        analysis = {
            "eval": alternatives[0]["eval"] if alternatives else None,
            "best_equity": alternatives[0]["equity"] if alternatives else 0,
            "equity_loss": 0, "ply": _level_ply(level), "decision": False,
            "alternatives": alternatives,
        }
    info = {"eval_level": level, "ply": _level_ply(level), "model_id": model_id(),
            "model_name": DISPLAY_NAME, "timestamp": int(time.time())}
    build = engine_build()
    if build:
        info["engine_build"] = build
    if result.get("elapsed") is not None:
        info["duration_ms"] = round(result["elapsed"] * 1000)
    return {"info": info, "analysis": analysis}


def _dice_field(dist: dict, market: dict | None) -> dict:
    """A dice map and its market count as ``gvformat`` keeps them on a decision."""
    out = {"ply": _level_ply(dist["eval_level"]), "roller": dist["roller"], "doubled": dist["doubled"],
           "jacoby": dist["jacoby"], "beaver": dist["beaver"], "won": dist["won"],
           "average": dist["average"], "rolls": dist["rolls"], "market": None}
    if market:
        out["market"] = {"ply": _level_ply(market["eval_level"]), "decision": market["decision"],
                         "pass": market["pass"], "too_good": market["too_good"],
                         "gainers": market["gainers"], "rolls": market["rolls"]}
    return out


def position_file(
    position_id: str,
    *,
    level: str = "3ply",
    grid_level: str | None = None,
    dice_level: str | None = None,
    play: str | None = None,
    jacoby: bool | None = None,
    beaver: bool | None = None,
    on_progress: "Callable[[int, int, str], None] | None" = None,
    on_step: "Callable[[str], None] | None" = None,
) -> tuple[dict, dict]:
    """A position analysed, as a ``.gvap`` document: ``(document, result)``.

    The decision is read at ``level``, as ``analyze_position`` reads it. With
    ``grid_level`` a cube decision carries its score grid read at that level;
    with ``dice_level`` its dice maps -- a cube decision's own rolls, with the
    market count, and the rolls after a double and a take where it can double;
    a checker play's the replies to ``play`` (or the best play). ``on_step``
    is told what is being read, for a caller printing progress.
    """
    from gvformat.position import position_document

    step = on_step or (lambda _what: None)
    state = parse_position_id(position_id)
    money = not state.away1 and not state.away2
    if jacoby is None:
        jacoby = state.jacoby if state.jacoby is not None else True
    if beaver is None:
        beaver = state.beaver if state.beaver is not None else True

    step(f"analysis ({level})")
    result = analyze_position(position_id, level=level, on_progress=on_progress,
                              jacoby=jacoby, beaver=beaver)
    block = analysis_block(result)
    analysis = block["analysis"]
    checker = result["kind"] == "checker"

    if grid_level:
        from .scoregrid import score_grid
        if checker:
            raise ValueError("a score grid is of a cube decision, and this is a checker play")
        step(f"score grid ({grid_level})")
        analysis["score_grid"] = score_grid(position_id, level=grid_level)

    if dice_level:
        from .dicemap import MARKET_LEVELS, can_double, dice_distribution, market_losers
        from .positionmove import _key
        if checker:
            alternatives = result["alternatives"]
            wanted = _key(play) if play else _key(alternatives[0]["notation"]) if alternatives else None
            at = next((i for i, a in enumerate(alternatives) if _key(a["notation"]) == wanted), None)
            if at is None:
                raise ValueError(f"{play!r} is not among the plays analysed")
            step(f"dice map of the replies to {alternatives[at]['notation']} ({dice_level})")
            dist = dice_distribution(position_id, level=dice_level, play=alternatives[at]["notation"],
                                     jacoby=jacoby, beaver=beaver)
            analysis["alternatives"][at]["dice_map"] = _dice_field(
                {**dist, "jacoby": jacoby and money, "beaver": beaver and money}, None)
        else:
            step(f"dice map ({dice_level})")
            dist = dice_distribution(position_id, level=dice_level, jacoby=jacoby, beaver=beaver)
            market = None
            if dice_level in MARKET_LEVELS:
                step(f"market losers ({dice_level})")
                market = market_losers(position_id, level=dice_level, jacoby=jacoby, beaver=beaver)
            rules = {"jacoby": jacoby and money, "beaver": beaver and money}
            analysis["dice_map"] = _dice_field({**dist, **rules}, market)
            if can_double(state):
                step(f"dice map after a double and a take ({dice_level})")
                doubled = dice_distribution(position_id, level=dice_level, doubled=True,
                                            jacoby=jacoby, beaver=beaver)
                analysis["dice_map_doubled"] = _dice_field({**doubled, **rules}, None)

    doc = position_document(
        board=state.board, mover_is_white=state.mover_is_white,
        dice=(state.die1, state.die2) if checker else None,
        cube_value=state.cube_value, cube_owner=state.cube_owner,
        match_length=state.match_length, away1=state.away1, away2=state.away2,
        crawford=state.is_crawford, jacoby=jacoby, beaver=beaver, blocks=[block],
    )
    return doc, result


def _alternatives(state: PositionState, moves) -> list[dict]:
    """Ranked moves, as OGXM ``Alt`` objects.

    The hand-off to ``_build_alternatives`` is deliberate: it is the same
    function that writes a stored match's alternatives, so a position analysed
    here and a ply analysed by ``gvan-match`` produce byte-identical move
    structures -- notation, ``{from, pips}`` steps and all -- instead of two
    step encoders that drift.
    """
    from bgsage.text_export import compute_move_notation

    options = [
        {
            "move": compute_move_notation(
                state.board, list(m.board), state.die1, state.die2),
            "equity": round(float(m.equity), 4),
            "eval_level": _normalize_eval_level(m.eval_level),
            "probs": _probs(m.probs),
        }
        for m in moves
    ]
    # ``state.board`` is already the pre-move board in the mover's own
    # perspective (own checkers positive, opponent's negative), which is exactly
    # the frame the step splitter wants. Without it a one-checker two-die move
    # is split larger-die-first and can be routed through a point the opponent
    # has made -- and the position editor draws its board arrows straight from
    # these steps, so the move is shown landing on a stack of enemy checkers and
    # carrying on.
    return _build_alternatives(
        options, state.mover_is_white, state.die1, state.die2, state.board)


def _cube(action) -> dict:
    """A cube action, in the vocabulary an OGXM cube analysis uses.

    ``equity_loss`` and ``played_action`` are the two fields a stored cube
    analysis carries that are absent here, and they are absent for a reason:
    an edited position has no action to score, only a correct one to name.
    """
    should_double = bool(action.should_double)
    return {
        "correct_action": "double" if should_double else "no_double",
        # The responder's half. A stored analysis records the take/pass a
        # player actually chose; with nobody to have chosen, the useful thing
        # is what the opponent *should* do if doubled -- which is also what
        # makes a double/take vs double/pass reading possible at all.
        "correct_response": "take" if action.should_take else "pass",
        "no_double_equity": round(float(action.equity_nd), 4),
        "double_take_equity": round(float(action.equity_dt), 4),
        "double_pass_equity": round(float(action.equity_dp), 4),
        "eval": _probs_to_eval(_probs(action.probs)),
        "eval_level": _normalize_eval_level(action.eval_level),
        "is_beaver": bool(getattr(action, "is_beaver", False)),
        # A rollout's standard errors on the two cubeful equities it measures
        # (a pass is a constant). Read-outs only: OGXM v2's cube decision has no
        # field for them, so `analysis_block` does not carry them into a file.
        **_cube_se(action),
    }


def _cube_se(action) -> dict:
    out = {}
    for key, attr in (("no_double_se", "equity_nd_se"), ("double_take_se", "equity_dt_se"),
                      ("double_gap_se", "equity_double_gap_se")):
        se = getattr(action, attr, None)
        if se is not None:
            out[key] = round(float(se), 4)
    return out


def _probs(p) -> list[float]:
    """Flat ``[win, gammon_win, bg_win, gammon_loss, bg_loss]``.

    Four decimals, not the three ``game_eval`` stores: that rounding is the
    binary format's business (it quantises on write anyway), and a live panel
    showing one position has no reason to throw away a digit.
    """
    return [
        round(float(p.win), 4),
        round(float(p.gammon_win), 4),
        round(float(p.backgammon_win), 4),
        round(float(p.gammon_loss), 4),
        round(float(p.backgammon_loss), 4),
    ]


# --- Analysis output ---------------------------------------------------------

def print_checker_play(result: dict) -> None:
    d1, d2 = result["dice"]
    print(f"\nChecker play ({result['eval_level']})  die1={d1} die2={d2}")
    print(f"  {'Equity':>8}  {'Diff':>7}  {'Win':>6}  {'GW':>6}  {'GL':>6}  Move")
    for i, alt in enumerate(result["alternatives"][:10]):
        marker = " *" if i == 0 else "  "
        ev = alt.get("eval") or {}
        print(
            f"{marker} {alt['equity']:+8.4f}  {alt['diff']:+7.4f}"
            f"  {ev.get('win', 0):6.1%}  {ev.get('gammon_win', 0):6.1%}"
            f"  {ev.get('gammon_loss', 0):6.1%}  {alt['notation']}"
        )


def print_cube_action(result: dict) -> None:
    cube = result["cube"]
    print(f"\nCube action ({result['eval_level']})")
    print(f"  ND equity : {cube['no_double_equity']:+.4f}")
    print(f"  DT equity : {cube['double_take_equity']:+.4f}")
    print(f"  DP equity : {cube['double_pass_equity']:+.4f}")
    print(f"  Action    : {cube['correct_action']}"
          + (f"/{cube['correct_response']}" if cube["correct_action"] == "double" else ""))
    ev = cube["eval"]
    print(f"  Win {ev['win']:.1%}  GW {ev['gammon_win']:.1%}  GL {ev['gammon_loss']:.1%}")


# --- Main --------------------------------------------------------------------

def main() -> None:
    t0 = time.perf_counter()
    parser = argparse.ArgumentParser(
        description="Analyze a position from an XGID or OGID string")
    parser.add_argument(
        "position_id",
        help="XGID or OGID string (format detected; XGID=/OGID= prefix optional)")
    parser.add_argument(
        "--level", default=None, choices=EVAL_LEVELS,
        help="Eval level (default: 3ply; 2ply with --dice)")
    parser.add_argument(
        "--jacoby", action=argparse.BooleanOptionalAction, default=None,
        help="Money games: analyse with or without the Jacoby rule, gammons "
             "counting single while the cube is centred. Default: what the id "
             "says -- an XGID's rules field -- and on for an OGID, which cannot "
             "say. Ignored at a match score")
    parser.add_argument(
        "--beaver", action=argparse.BooleanOptionalAction, default=None,
        help="Money games: allow or forbid beavers. Default: what the id says "
             "-- an XGID's rules field -- and allowed for an OGID. Ignored at a "
             "match score")
    parser.add_argument(
        "--dice", action="store_true",
        help="Print the dice map instead (gvanalysis.dicemap): at a cube "
             "decision the equity after each of the 36 rolls, at a checker play "
             "the opponent's replies to a play, and at a cube decision the market "
             "losers too. n-ply levels only")
    parser.add_argument(
        "--play", default=None,
        help="With --dice at a checker play: the play whose replies to map, as "
             "the analysis names it (default: the best play)")
    parser.add_argument(
        "--after-take", action="store_true",
        help="With --dice at a cube decision: the rolls after a double and a take")
    parser.add_argument(
        "--grid", nargs="?", const="3ply", default=None, metavar="LEVEL",
        choices=("3ply", "truncated2", "truncated3"),
        help="At a cube decision: the score grid, the decision read at every "
             "score from 7-away to 2-away for each side (gvanalysis.scoregrid). "
             "LEVEL is 3ply (default, seconds), truncated2 (SR+) or truncated3 "
             "(SR++), minutes")
    parser.add_argument(
        "--out", default=None, metavar="FILE.gvap",
        help="Write the position and its analysis to a .gvap file, which "
             "GammonView's position analyser opens. With --grid the file keeps "
             "the score grid, and with --dice the dice maps (read at 2ply unless "
             "--level names an n-ply level)")
    parser.add_argument(
        "--no-progress", action="store_true",
        help="Suppress the rollout progress bar (it is stderr-only and already "
             "a no-op when stderr is not a TTY)")
    args = parser.parse_args()
    if args.out:
        if args.after_take:
            parser.error("--after-take goes with --dice alone; a file keeps both cube maps")
        if args.play and not args.dice:
            parser.error("--play goes with --dice")
        _write_position_file(args, parser)
        return
    if args.level is None:
        args.level = "2ply" if args.dice else "3ply"
    if (args.play or args.after_take) and not args.dice:
        parser.error("--play and --after-take go with --dice")

    fmt = "OGID" if looks_like_ogid(args.position_id) else "XGID"
    state = parse_position_id(args.position_id)
    jacoby = args.jacoby if args.jacoby is not None else (
        state.jacoby if state.jacoby is not None else True)
    beaver = args.beaver if args.beaver is not None else (
        state.beaver if state.beaver is not None else True)
    context = ("money game, " + ("Jacoby" if jacoby else "no Jacoby")
               + (", beavers" if beaver else ", no beavers")
               if state.away1 == 0 else f"match {state.away1}-away vs {state.away2}-away")
    print(f"Position ({fmt}): cube={state.cube_value} ({state.cube_owner})  {context}"
          + ("  [Crawford]" if state.is_crawford else ""))

    if args.grid:
        from .scoregrid import ScoreGridError, print_score_grid, score_grid
        try:
            print_score_grid(score_grid(args.position_id, level=args.grid))
        except ScoreGridError as e:
            parser.error(str(e))
        print(f"\nAnalysis time: {time.perf_counter() - t0:.2f}s")
        return

    if args.dice:
        from .dicemap import (DICE_LEVELS, MARKET_LEVELS, DiceMapError, dice_distribution,
                               market_losers, print_dice_map, print_market_losers)
        if args.level not in DICE_LEVELS:
            parser.error(f"--dice reads at {', '.join(DICE_LEVELS)}; rolling out each roll is not supported")
        try:
            result = dice_distribution(args.position_id, level=args.level, play=args.play,
                                       doubled=args.after_take, jacoby=jacoby, beaver=beaver)
        except DiceMapError as e:
            parser.error(str(e))
        print_dice_map(result)
        # A cube map carries its market losers, where there is a market to lose.
        if result["roller"] == "mover" and not args.after_take and args.level in MARKET_LEVELS:
            market = market_losers(args.position_id, level=args.level, jacoby=jacoby, beaver=beaver)
            if market:
                print_market_losers(market)
        print(f"\nAnalysis time: {time.perf_counter() - t0:.2f}s")
        return

    # A rollout at this CLI is a deliberate minutes-long run, and until now it
    # printed nothing at all until it finished. The bar lives on stderr, so
    # piping the report somewhere stays clean.
    bar = None
    if not args.no_progress and args.level in ROLLOUT_LEVELS:
        bar = ProgressBar(0, label="Rolling out", unit="trials")

    def _progress(done: int, total: int, phase: str) -> None:
        if bar is None:
            return
        if phase == "finalizing":
            # Each promoted move restarts its own 0 -> n_trials arc; bgsage
            # signals the restart with done == 0.
            if done == 0 or bar.total != total:
                bar.reset(total, label="Finalizing")
            bar.set(done)
        else:
            if bar.total != total:
                bar.reset(total, label="Rolling out")
            # The trial phase deliberately counts past its own total once
            # promotions begin; clamp so the bar never reads over 100%.
            bar.set(min(done, total))

    try:
        result = analyze_position(args.position_id, level=args.level,
                                  on_progress=_progress, jacoby=jacoby,
                                  beaver=beaver)
    finally:
        if bar is not None:
            bar.clear()

    if result["kind"] == "checker":
        print_checker_play(result)
    else:
        print_cube_action(result)

    print(f"\nAnalysis time: {time.perf_counter() - t0:.2f}s")


if __name__ == "__main__":
    main()


def _write_position_file(args, parser) -> None:
    """``--out``: the analysis, and the grid and dice maps asked for, as a ``.gvap``."""
    from gvformat import write_gvab

    from .dicemap import DICE_LEVELS

    t0 = time.perf_counter()
    level = args.level or "3ply"
    # A map is 21 searches (and a market count 441 more), so it is read at
    # 2ply unless an n-ply level was asked for by name.
    dice_level = None
    if args.dice:
        dice_level = args.level if args.level in DICE_LEVELS else "2ply"
    try:
        doc, result = position_file(
            args.position_id, level=level, grid_level=args.grid, dice_level=dice_level,
            play=args.play, jacoby=args.jacoby, beaver=args.beaver,
            on_step=lambda what: print(f"Reading the {what}...", flush=True))
    except ValueError as e:
        parser.error(str(e))
    if result["kind"] == "checker":
        print_checker_play(result)
    else:
        print_cube_action(result)
    analysis = doc["games"][-1]["plies"][-1]["analyses"][0]
    if analysis.get("score_grid"):
        from .scoregrid import print_score_grid
        print_score_grid(analysis["score_grid"])
    with open(args.out, "wb") as f:
        f.write(write_gvab(doc))
    print(f"\nWrote {args.out}  ({time.perf_counter() - t0:.2f}s)")

