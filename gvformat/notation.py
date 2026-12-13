# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Nicholas Vlamis

"""Canonical OGXM move-notation rendering (pure stdlib, zero deps).

The one place every writer renders a checker play to its display string, so
XG-import, BGF-import, the match analyzer, and reconstruction all agree
byte-for-byte on the ``notation`` field:

  - ``bar`` for an entry from the bar (never ``25``), ``off`` for a bear-off
    (never ``0``);
  - hops collapse to a single span (``13/7 7/3`` -> ``13/3``) unless the
    checker was hit-and-continued through the intermediate point, which stays
    split with the ``*`` on the leg that hit (``8/7* 7/1``);
  - identical legs group with a repeat count (``4/2 4/2`` -> ``4/2(2)``).

This is a faithful port of ``bgsage.text_export.compute_move_notation`` as of
bgsage 2.1 (the reference the analyzer path already renders through, via bgsage). ``gvformat``
is deliberately engine-free, so the algorithm is reproduced here rather than
imported; keep it in lockstep with the bgsage function and with the JS mirror
(``gvformat-js/src/notation.js``).

Board convention (identical to ``compute_move_notation``): the mover's own
perspective -- index ``1``..``24`` are signed point counts (positive = the
mover's checkers, negative = the opponent's), index ``25`` is the mover's bar
(a non-negative count), and borne-off checkers are implicit (derived from the
drop in the mover's on-board checker total). Opponent bar/off are irrelevant to
the string and need not be represented. Helpers below convert the XG P1-frame
and BGF absolute frame into this frame.
"""

from __future__ import annotations


def _is_die(value: int) -> bool:
    return isinstance(value, int) and 1 <= value <= 6


def _legal_single_die_moves(
    board: list[int], die: int
) -> list[tuple[int, int, list[int]]]:
    """Legal single-die moves for the mover: ``(from, to, board_after)``.

    The engine's rules, in pure Python: a bar checker must enter first, bearing
    off needs every checker home, and an oversize die bears off only from the
    highest occupied point. Index 0 (the opponent's bar) is never touched --
    this frame does not represent it -- so a hit just turns a ``-1`` into ``1``.
    """
    moves: list[tuple[int, int, list[int]]] = []
    if board[25] > 0:
        target = 25 - die
        if board[target] >= -1:
            after = list(board)
            after[25] -= 1
            after[target] = 1 if after[target] == -1 else after[target] + 1
            moves.append((25, target, after))
        return moves

    bearoff = all(board[p] <= 0 for p in range(7, 25))
    highest = 0
    if bearoff:
        for p in range(6, 0, -1):
            if board[p] > 0:
                highest = p
                break

    for p in range(1, 25):
        if board[p] <= 0:
            continue
        target = p - die
        if target >= 1:
            if board[target] >= -1:
                after = list(board)
                after[p] -= 1
                after[target] = 1 if after[target] == -1 else after[target] + 1
                moves.append((p, target, after))
        elif bearoff and (target == 0 or p == highest):
            after = list(board)
            after[p] -= 1
            moves.append((p, 0, after))
    return moves


def _resolve_legal_steps(
    before: list[int], after: list[int], die1: int, die2: int
) -> list[tuple[int, int, bool]] | None:
    """The checker plays that take ``before`` to ``after`` with this roll, one
    ``(from, to, hit)`` per checker journey, found by searching sequences of
    legal single-die moves -- so every step is a play that can be made.

    The board diff alone cannot say which die moved which checker: with a 6-3
    and checkers on the 5- and 4-points, 5/2 4/off is the only legal reading
    (the 6 bears the 4-point checker off once the 5-point is empty), but a
    die-first pairing gives "5/off 4/2". And a bar entry is always the first
    step, so ``bar/21* 24/21`` -- not ``bar/21 24/21*`` -- names the hit.

    Chained steps merge into one journey (13/8 then 8/5 reads 13/5) but never
    across a hit (24/18* 18/13). Boards compare on points 1-25 only. Returns
    ``None`` when no legal sequence connects the boards (no dice, or not this
    roll's play), so the caller falls back to the diff pairing.
    """
    if not (_is_die(die1) and _is_die(die2)) or len(before) != 26 or len(after) != 26:
        return None
    target = list(after[1:26])
    if list(before[1:26]) == target:
        return []
    start = [0] + list(before[1:26])
    goal = [0] + target

    def search(board: list[int], dice: list[int]) -> list[tuple[int, int, bool]] | None:
        tried: set[int] = set()
        for i, die in enumerate(dice):
            if die in tried:
                continue
            tried.add(die)
            rest = dice[:i] + dice[i + 1:]
            for frm, to, next_board in _legal_single_die_moves(board, die):
                # Only a point holding more checkers than it ends the turn with
                # can still lose one -- this keeps the search to a few branches.
                if board[frm] <= goal[frm]:
                    continue
                step = (frm, to, 1 <= to <= 24 and board[to] == -1)
                if next_board == goal:
                    return [step]
                if not rest:
                    continue
                tail = search(next_board, rest)
                if tail is not None:
                    return [step] + tail
        return None

    plays = search(start, [die1] * 4 if die1 == die2 else [die1, die2])
    if plays is None:
        return None

    # Checkers are indistinguishable, so a step from a point an earlier step
    # reached continues that journey (the latest one, when several could).
    steps: list[tuple[int, int, bool]] = []
    for frm, to, hit in plays:
        for i in range(len(steps) - 1, -1, -1):
            prior_from, prior_to, prior_hit = steps[i]
            if prior_to == frm and not prior_hit:
                steps[i] = (prior_from, to, hit)
                break
        else:
            steps.append((frm, to, hit))
    return steps


def _pair_by_board_diff(
    before: list[int], after: list[int], die1: int, die2: int
) -> list[tuple[int, int, bool]]:
    """Pair the points that lost checkers with the points that gained them, by
    die value first and arbitrarily after that -- bgsage's historical rule,
    kept only for boards no legal play of the roll connects. It can name a
    pairing nobody could play, but it always describes the board change.
    """
    hit_points: set[int] = set()
    for i in range(1, 25):
        if before[i] < 0 and (after[i] >= 0 or after[i] > before[i]):
            hit_points.add(i)

    from_pts: list[int] = []
    to_pts: list[int] = []

    bar_diff = after[25] - before[25]
    if bar_diff < 0:
        from_pts.extend([25] * (-bar_diff))

    for i in range(1, 25):
        wb = before[i] if before[i] > 0 else 0
        wa = after[i] if after[i] > 0 else 0
        if before[i] < 0 and after[i] > 0:
            wa = after[i]
            wb = 0
        elif before[i] > 0 and after[i] < 0:
            wb = before[i]
            wa = 0
        diff = wa - wb
        if diff > 0:
            to_pts.extend([i] * diff)
        elif diff < 0:
            from_pts.extend([i] * (-diff))

    on_board_before = before[25] + sum(v for v in before[1:25] if v > 0)
    on_board_after = after[25] + sum(v for v in after[1:25] if v > 0)
    borne_off = on_board_before - on_board_after
    to_pts.extend([0] * borne_off)

    from_pts.sort(reverse=True)
    to_pts.sort(reverse=True)

    dice = [die1, die1, die1, die1] if die1 == die2 else [die1, die2]
    moves: list[tuple[int, int, bool]] = []
    used_from = [False] * len(from_pts)
    used_to = [False] * len(to_pts)
    used_die = [False] * len(dice)

    for di, d in enumerate(dice):
        if used_die[di]:
            continue
        for fi, f in enumerate(from_pts):
            if used_from[fi]:
                continue
            expected = (25 - d) if f == 25 else (f - d)
            for ti, t in enumerate(to_pts):
                if used_to[ti]:
                    continue
                if t == expected or (expected <= 0 and t == 0):
                    is_hit = t in hit_points
                    if is_hit:
                        hit_points.discard(t)
                    moves.append((f, t, is_hit))
                    used_from[fi] = used_to[ti] = used_die[di] = True
                    break
                if used_die[di]:
                    break

    for fi, f in enumerate(from_pts):
        if used_from[fi]:
            continue
        for ti, t in enumerate(to_pts):
            if used_to[ti]:
                continue
            is_hit = t in hit_points
            if is_hit:
                hit_points.discard(t)
            moves.append((f, t, is_hit))
            used_from[fi] = used_to[ti] = True
            break

    # Split a span that crosses an intermediate point the checker *hit* on the
    # way through, so the hit shows (e.g. "24/20" with 2-2 through a blot on 22
    # -> "24/22* 22/20"). A clean span (no intermediate hit) stays collapsed.
    if die1 == die2:
        die = die1
        for mi in range(len(moves) - 1, -1, -1):
            f, t, h = moves[mi]
            dist = (25 - t) if f == 25 else (f - t)
            if dist <= die or dist % die != 0:
                continue
            n_dice = dist // die
            hit_mids: list[int] = []
            for i in range(1, n_dice):
                mid = (25 - i * die) if f == 25 else (f - i * die)
                if 1 <= mid <= 24 and mid in hit_points:
                    hit_mids.append(mid)
            if not hit_mids:
                continue
            for hm in hit_mids:
                hit_points.discard(hm)
            sub_moves: list[tuple[int, int, bool]] = []
            prev = f
            for hm in hit_mids:
                sub_moves.append((prev, hm, True))
                prev = hm
            sub_moves.append((prev, t, h))
            moves[mi:mi + 1] = sub_moves
    else:
        for mi in range(len(moves) - 1, -1, -1):
            f, t, h = moves[mi]
            dist = (25 - t) if f == 25 else (f - t)
            if dist != die1 + die2:
                continue
            for d1, d2 in [(die1, die2), (die2, die1)]:
                mid = (25 - d1) if f == 25 else (f - d1)
                if 1 <= mid <= 24 and mid in hit_points:
                    hit_points.discard(mid)
                    moves[mi:mi + 1] = [(f, mid, True), (mid, t, h)]
                    break

    return moves


def canonical_notation(
    before: list[int], after: list[int], die1: int, die2: int
) -> str:
    """Render a checker play from mover-perspective before/after boards.

    ``before``/``after`` follow the mover-perspective convention documented in
    this module. Returns notation like ``"13/7 8/7"``, ``"bar/20*"``, or
    ``"6/off(2)"`` -- an empty string for a no-move (dance). The steps come
    from a legal play of the dice; boards no play of the roll connects fall
    back to pairing the board diff (bgsage 2.1's rule).
    """
    moves = _resolve_legal_steps(before, after, die1, die2)
    if moves is None:
        moves = _pair_by_board_diff(before, after, die1, die2)

    # Highest origin first; among identical moves the hit leads (bar/23* bar/23).
    moves.sort(key=lambda m: (-m[0], -m[1], not m[2]))

    combined: list[list] = []
    for f, t, h in moves:
        if combined and combined[-1][0] == f and combined[-1][1] == t and combined[-1][2] == h:
            combined[-1][3] += 1
        else:
            combined.append([f, t, h, 1])

    parts = []
    for f, t, h, count in combined:
        fs = "bar" if f == 25 else str(f)
        ts = "off" if t == 0 else str(t)
        hs = "*" if h else ""
        ms = f"{fs}/{ts}{hs}"
        parts.append(f"{ms}({count})" if count > 1 else ms)
    return " ".join(parts)


def from_xg_p1_frame(board: list[int], mover_is_p1: bool) -> list[int]:
    """Convert an XG raw P1-frame board (index 1-24 signed +P1/-P2, index 0 =
    P1's bar as a positive count, index 25 = P2's bar stored negative) into the
    mover-perspective frame ``canonical_notation`` expects.

    Borne-off checkers are off-board in the P1 frame (not stored), so the
    on-board count naturally drops -- ``canonical_notation`` derives bear-offs
    from that drop, so nothing extra is needed here.
    """
    m = [0] * 26
    if mover_is_p1:
        for i in range(1, 25):
            m[i] = board[i]
        m[25] = board[0]          # P1's own bar (positive count)
    else:
        for i in range(1, 25):
            m[i] = -board[25 - i]  # P2's point i lives at P1 index 25-i, sign flip
        m[25] = -board[25]         # P2's bar stored negative -> positive count
    return m


def from_bgf_abs_frame(board: list[int], pid: int) -> list[int]:
    """Convert a BGF absolute board (index 1-24 signed +green/-red, index 25 =
    green's bar count, index 0 = red's bar count) into the mover-perspective
    frame ``canonical_notation`` expects. ``pid`` is BGF's raw mover flag
    (green = -1, red = 1)."""
    m = [0] * 26
    if pid == -1:                  # green mover (green stored positive)
        for i in range(1, 25):
            m[i] = board[i]
        m[25] = board[25]          # green's bar
    else:                          # red mover; red point i lives at abs 25-i
        for i in range(1, 25):
            m[i] = -board[25 - i]  # red stored negative -> positive; opp -> negative
        m[25] = board[0]           # red's bar
    return m
