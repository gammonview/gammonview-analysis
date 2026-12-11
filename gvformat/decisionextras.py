# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Nicholas Vlamis

"""A decision's score grid and dice maps, as document fields and as records.

Engine reads that cost seconds to minutes (an SR++ grid is minutes of a
computer), kept on the decision they are about so a file opens with them rather
than reading them again. In the document they are fields of a decision's
analysis object:

``analysis["score_grid"]``
    a cube decision read at other match scores: cells as ``@gammonview/engine``'s
    ``score_grid_row`` gives them
``analysis["dice_map"]``
    the mover's 21 rolls (a cube decision), with its market count in ``market``
``analysis["dice_map_doubled"]``
    the same rolls after a double and a take
``analysis["rollout_se"]``
    a rolled-out cube decision's standard errors, ``{no_double, double_take,
    double_gap}``: the last of double/take minus no double, the doubling
    question's own (each optional, at least one)
    (an alternative's ``rollout_se`` is v2's own field and is not this)
``alternative["dice_map"]``
    the opponent's replies to that play

On the wire (profile, "Values of ours on a decision") each is an ``ANNO`` record
of ours at decision or alternative scope, keyed ``x-gammonview-scoregrid``,
``x-gammonview-dicemap``, ``x-gammonview-dicemap.doubled`` and
``x-gammonview-rollout-se``, its value ``1:``
and compact JSON. They ride the document's own annotation machinery, so this
module only turns fields into records before a write (:func:`lower_extras`) and
records back into fields after a read (:func:`lift_extras`). Equities come back
at four places.

A record of ours this reader cannot read (a later body version) stays in
``annotations``, where the writer passes it through; a document that holds both
such a record and the field it would become is refused.

Mirrors ``gvformat-js/src/decisionextras.js`` byte for byte.
"""

from __future__ import annotations

import json
import math

SCORE_GRID_KEY = "x-gammonview-scoregrid"
DICE_MAP_KEY = "x-gammonview-dicemap"
DICE_MAP_DOUBLED_KEY = "x-gammonview-dicemap.doubled"
ROLLOUT_SE_KEY = "x-gammonview-rollout-se"
_VERSION = "1:"

_DECISION_FIELDS = (
    ("score_grid", SCORE_GRID_KEY),
    ("dice_map", DICE_MAP_KEY),
    ("dice_map_doubled", DICE_MAP_DOUBLED_KEY),
    ("rollout_se", ROLLOUT_SE_KEY),
)
_ALTERNATIVE_FIELDS = (("dice_map", DICE_MAP_KEY),)

#: The levels a grid cell is read at.
GRID_LEVELS = ("3ply", "truncated2", "truncated3")
_ACTIONS = {"no_double": "ND", "double_take": "DT", "double_pass": "DP", "too_good": "TG"}
_ACTION_OF = {v: k for k, v in _ACTIONS.items()}
_MARKS = {"double_take": "DT", "double_pass": "DP", "too_good": "TG"}
_MARK_OF = {v: k for k, v in _MARKS.items()}
#: A dice map is read at 1- to 4-ply, its market count a ply deeper than 1.
_MAP_PLIES = (1, 2, 3, 4)
_MARKET_PLIES = (2, 3, 4)
_ROLLS = [f"{a}{b}" for a in range(1, 7) for b in range(a, 7)]


def _r4(x: float):
    """Four places, as JavaScript's ``Math.round`` gives them, and an integral
    value as an int, as ``JSON.stringify`` writes it."""
    v = math.floor(x * 1e4 + 0.5) / 1e4
    return int(v) if v == int(v) else v


def _num(x) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def _count(x) -> bool:
    return isinstance(x, int) and not isinstance(x, bool) and x >= 0


def _dumps(b) -> str:
    return _VERSION + json.dumps(b, separators=(",", ":"), ensure_ascii=False)


def _body(value):
    if not isinstance(value, str) or not value.startswith(_VERSION):
        return None
    try:
        return json.loads(value[len(_VERSION):])
    except ValueError:
        return None


def _fail(what: str):
    raise ValueError(f"{what} is not one the codec can write")


# --- the score grid ---------------------------------------------------------


def encode_score_grid(cells) -> str:
    """A grid's cells as a record value: each ``[away1, away2, action, nd, dt,
    dp, level]``, or ``[away1, away2, null, level]`` for a dead cube."""
    if not isinstance(cells, list) or not cells:
        _fail("a score grid")
    out = []
    for c in cells:
        if (not isinstance(c, dict) or not _count(c.get("away1")) or not _count(c.get("away2"))
                or c.get("level") not in GRID_LEVELS):
            _fail("a grid cell")
        if c.get("dead"):
            out.append([c["away1"], c["away2"], None, c["level"]])
            continue
        if c.get("action") not in _ACTIONS or not all(_num(c.get(k)) for k in ("nd", "dt", "dp")):
            _fail("a grid cell")
        out.append([c["away1"], c["away2"], _ACTIONS[c["action"]],
                    _r4(c["nd"]), _r4(c["dt"]), _r4(c["dp"]), c["level"]])
    out.sort(key=lambda r: (r[0], r[1]))
    if len({(r[0], r[1]) for r in out}) != len(out):
        _fail("a grid with a score twice")
    return _dumps({"cells": out})


def decode_score_grid(value):
    """The cells of a score grid value, or None if it is not one this reads."""
    b = _body(value)
    if not isinstance(b, dict) or not isinstance(b.get("cells"), list):
        return None
    cells = []
    for c in b["cells"]:
        if not isinstance(c, list) or len(c) < 3 or not _count(c[0]) or not _count(c[1]):
            return None
        if c[2] is None and len(c) == 4 and c[3] in GRID_LEVELS:
            cells.append({"away1": c[0], "away2": c[1], "dead": True, "action": None,
                          "nd": None, "dt": None, "dp": None, "level": c[3]})
        elif (len(c) == 7 and c[2] in _ACTION_OF and _num(c[3]) and _num(c[4]) and _num(c[5])
              and c[6] in GRID_LEVELS):
            cells.append({"away1": c[0], "away2": c[1], "dead": False, "action": _ACTION_OF[c[2]],
                          "nd": c[3], "dt": c[4], "dp": c[5], "level": c[6]})
        else:
            return None
    return cells or None


# --- the dice map -----------------------------------------------------------


def _dice_text(d):
    if (isinstance(d, (list, tuple)) and len(d) == 2 and all(_count(x) for x in d)
            and 1 <= d[0] <= d[1] <= 6):
        return f"{d[0]}{d[1]}"
    return None


def _dice_of(s: str) -> list[int]:
    return [int(s[0]), int(s[1])]


def _weight_of(s: str) -> int:
    return 1 if s[0] == s[1] else 2


def _all21(texts) -> bool:
    return len(texts) == 21 and len(set(texts)) == 21 and all(t in _ROLLS for t in texts)


def encode_dice_map(m) -> str:
    """A dice map as a record value: ``{ply, roller, doubled, rules, won?,
    average, rolls: [["<d1><d2>", equity, mark?]...], market?}``."""
    if not isinstance(m, dict) or m.get("ply") not in _MAP_PLIES or m.get("roller") not in ("mover", "opponent"):
        _fail("a dice map")
    b: dict = {
        "ply": m["ply"], "roller": m["roller"], "doubled": bool(m.get("doubled")),
        "rules": ("" if m.get("jacoby") is False else "j") + ("" if m.get("beaver") is False else "b"),
    }
    if m.get("won"):
        b["won"] = True
    else:
        rolls = m.get("rolls") if isinstance(m.get("rolls"), list) else []
        if not _num(m.get("average")) or not _all21(
                [_dice_text(r.get("dice")) if isinstance(r, dict) else None for r in rolls]):
            _fail("a dice map")
        b["average"] = _r4(m["average"])
        b["rolls"] = []
        for r in rolls:
            if not _num(r.get("equity")):
                _fail("a dice map")
            row = [_dice_text(r["dice"]), _r4(r["equity"])]
            if "cube" in r:
                if r["cube"] is not None and r["cube"] not in _MARKS:
                    _fail("a dice map")
                row.append(None if r["cube"] is None else _MARKS[r["cube"]])
            b["rolls"].append(row)
    mk = m.get("market")
    if mk is not None:
        rolls = mk.get("rolls") if isinstance(mk, dict) and isinstance(mk.get("rolls"), list) else []
        if (mk.get("ply") not in _MARKET_PLIES if isinstance(mk, dict) else True) \
                or not all(_count(mk.get(k)) for k in ("pass", "too_good", "gainers")) \
                or not (mk.get("decision") is None or mk.get("decision") in _ACTIONS) \
                or not _all21([_dice_text(r.get("dice")) if isinstance(r, dict) else None for r in rolls]) \
                or not all(_count(r.get(k)) for r in rolls for k in ("pass", "too_good", "gainers")):
            _fail("a market count")
        b["market"] = [mk["ply"], mk.get("decision"), mk["pass"], mk["too_good"], mk["gainers"],
                       [[_dice_text(r["dice"]), r["pass"], r["too_good"], r["gainers"]] for r in rolls]]
    return _dumps(b)


def decode_dice_map(value):
    """A dice map value as the field holds it, or None if it is not one this reads."""
    b = _body(value)
    if (not isinstance(b, dict) or b.get("ply") not in _MAP_PLIES or b.get("roller") not in ("mover", "opponent")
            or not isinstance(b.get("rules"), str)):
        return None
    out: dict = {
        "ply": b["ply"], "roller": b["roller"], "doubled": bool(b.get("doubled")),
        "jacoby": "j" in b["rules"], "beaver": "b" in b["rules"],
        "won": bool(b.get("won")), "average": None, "rolls": [], "market": None,
    }
    if not out["won"]:
        rows = b.get("rolls")
        if not _num(b.get("average")) or not isinstance(rows, list) or not _all21(
                [r[0] if isinstance(r, list) and r else None for r in rows]):
            return None
        for row in rows:
            if not _num(row[1] if len(row) > 1 else None) or len(row) > 3:
                return None
            roll = {"dice": _dice_of(row[0]), "weight": _weight_of(row[0]), "equity": row[1]}
            if len(row) == 3:
                if row[2] is not None and row[2] not in _MARK_OF:
                    return None
                roll["cube"] = None if row[2] is None else _MARK_OF[row[2]]
            out["rolls"].append(roll)
        out["average"] = b["average"]
    if "market" in b:
        mk = b["market"]
        if (not isinstance(mk, list) or len(mk) != 6 or mk[0] not in _MARKET_PLIES
                or not (mk[1] is None or mk[1] in _ACTIONS) or not all(_count(x) for x in mk[2:5])
                or not isinstance(mk[5], list)
                or not _all21([r[0] if isinstance(r, list) and r else None for r in mk[5]])
                or not all(len(r) == 4 and all(_count(x) for x in r[1:]) for r in mk[5])):
            return None
        out["market"] = {
            "ply": mk[0], "decision": mk[1], "pass": mk[2], "too_good": mk[3], "gainers": mk[4],
            "rolls": [{"dice": _dice_of(r[0]), "weight": _weight_of(r[0]),
                       "pass": r[1], "too_good": r[2], "gainers": r[3]} for r in mk[5]],
        }
    return out


# --- a cube rollout's standard errors ---------------------------------------

_SE = (("no_double", "nd"), ("double_take", "dt"), ("double_gap", "dg"))


def encode_rollout_se(se) -> str:
    """A cube decision's standard errors as a record value: ``{nd?, dt?, dg?}``,
    at least one, each a finite equity no less than zero."""
    if not isinstance(se, dict):
        _fail("a cube's standard errors")
    b = {}
    for field, short in _SE:
        v = se.get(field)
        if v is None:
            continue
        if not _num(v) or v < 0:
            _fail("a cube's standard errors")
        b[short] = _r4(v)
    if not b:
        _fail("a cube's standard errors")
    return _dumps(b)


def decode_rollout_se(value):
    """A cube decision's standard errors as the field holds them, or None if
    the value is not one this reads."""
    b = _body(value)
    if not isinstance(b, dict) or not b or set(b) - {"nd", "dt", "dg"}:
        return None
    if not all(_num(v) and v >= 0 for v in b.values()):
        return None
    return {field: b[short] for field, short in _SE if short in b}


_ENCODE = {"score_grid": encode_score_grid, "dice_map": encode_dice_map, "dice_map_doubled": encode_dice_map,
           "rollout_se": encode_rollout_se}
_DECODE = {"score_grid": decode_score_grid, "dice_map": decode_dice_map, "dice_map_doubled": decode_dice_map,
           "rollout_se": decode_rollout_se}


# --- fields <-> records -----------------------------------------------------


def _holders(a: dict):
    out = [(a, _DECISION_FIELDS)]
    for name in ("missed_double", "cube_decision"):
        if isinstance(a.get(name), dict):
            out.append((a[name], _DECISION_FIELDS))
    for alt in a.get("alternatives") or []:
        if isinstance(alt, dict):
            out.append((alt, _ALTERNATIVE_FIELDS))
    return out


def lift_extras(objs) -> None:
    """After a read: on each analysis object of ``objs``, the records of ours
    this reads taken out of ``annotations`` and put in their fields."""
    for a in objs:
        if not isinstance(a, dict):
            continue
        for h, fields in _holders(a):
            recs = h.get("annotations")
            if not isinstance(recs, list):
                continue
            keep = []
            for rec in recs:
                # Only a bare record is ours to lift: one with a language, an
                # author or a drawing on it was written by someone else.
                bare = isinstance(rec, dict) and set(rec) <= {"key", "value"}
                field = next((f for f, key in fields if bare and rec.get("key") == key), None)
                value = _DECODE[field](rec.get("value")) if field and h.get(field) is None else None
                if value is not None:
                    h[field] = value
                else:
                    keep.append(rec)
            if keep:
                h["annotations"] = keep
            else:
                del h["annotations"]


def _has_fields(a) -> bool:
    return isinstance(a, dict) and any(h.get(f) is not None for h, fields in _holders(a) for f, _k in fields)


def _lowered(a: dict) -> dict:
    def copy(h: dict, fields) -> dict:
        out = dict(h)
        recs = []
        for f, key in fields:
            v = out.pop(f, None)
            if v is None:
                continue
            if any(isinstance(r, dict) and r.get("key") == key for r in h.get("annotations") or []):
                raise ValueError(f"a decision holds both {f} and an annotation keyed {key}")
            recs.append({"key": key, "value": _ENCODE[f](v)})
        if recs:
            out["annotations"] = list(h.get("annotations") or []) + recs
        return out

    out = copy(a, _DECISION_FIELDS)
    for name in ("missed_double", "cube_decision"):
        if isinstance(a.get(name), dict):
            out[name] = copy(a[name], _DECISION_FIELDS)
    if isinstance(a.get("alternatives"), list):
        out["alternatives"] = [copy(alt, _ALTERNATIVE_FIELDS) if isinstance(alt, dict) else alt
                               for alt in a["alternatives"]]
    return out


def lower_extras(doc: dict) -> dict:
    """Before a write: ``doc`` with each decision's fields turned into records
    of ours on its annotations. The document itself when it holds none; a copy
    along the path to them otherwise, the input untouched."""
    def ply_has(p) -> bool:
        return _has_fields(p.get("analysis")) or any(_has_fields(a) for a in p.get("analyses") or [])

    if not any(ply_has(p) for g in doc.get("games") or [] for p in g.get("plies") or []):
        return doc
    memo: dict[int, dict] = {}

    def low(a):
        if not _has_fields(a):
            return a
        if id(a) not in memo:
            memo[id(a)] = _lowered(a)
        return memo[id(a)]

    games = []
    for g in doc.get("games") or []:
        plies = []
        for p in g.get("plies") or []:
            if ply_has(p):
                p = dict(p)
                if "analysis" in p:
                    p["analysis"] = low(p["analysis"])
                if isinstance(p.get("analyses"), list):
                    p["analyses"] = [low(a) for a in p["analyses"]]
            plies.append(p)
        games.append({**g, "plies": plies})
    return {**doc, "games": games}
