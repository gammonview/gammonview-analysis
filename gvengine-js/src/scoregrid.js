// SPDX-License-Identifier: MIT
//
// The score grid: one cube decision read at every match score from 7-away to
// 2-away for each side -- ND, D/T, D/P or TG in each cell -- so a player can
// see where a position stops being a double, or starts being a pass, as the
// score moves. The board, the cube's value and its owner are the position's
// own; only the score changes. No Crawford game is in it: a 1-away side is
// outside the grid.
//
// Read a row at a time (one doubler's score against all six of the taker's),
// so the panel can fill in as it goes and a position changed mid-grid wastes
// one row rather than the grid. Each cell is the engine's cube read at `ply`
// -- 3-ply by default, the analysis panel's own depth, so the cell at the
// position's own score agrees with the panel. A whole grid is about two
// seconds at 3-ply on one thread.
//
// Pure: the engine (`engine.js`) is passed in, and nothing here knows where it
// runs. GammonView runs it in its analysis worker, in the dice map's panel.
//
// It has no native half, unlike the dice map: each cell is one `engine.cube`
// read, which `test/parity.test.mjs` already holds to `BgBotAnalyzer`.

import { parseOgid } from "@gammonview/gvformat/ogid.js";

/** The scores on each axis, nearest the end of the match first. */
export const GRID_AWAYS = [2, 3, 4, 5, 6, 7];

/**
 * The decision as the grid reads it: from the doubler's side. A double
 * already offered is the taker's decision, so the board is turned back onto
 * the side that doubled, as the analysis panel does. Null for a checker play,
 * or a position that cannot be read.
 */
function doubler_state(position_id) {
    let state;
    try { state = parseOgid(position_id); } catch { return null; }
    if (state.gameState === "D") return state.flipped();
    const cube_decision = state.isCubeDecision || !(state.die1 && state.die2);
    return cube_decision ? state : null;
}

/**
 * Whether `position_id` has a score grid: a cube decision -- or a double
 * already offered -- with the cube not on the taker's side.
 *
 * @param {string} position_id  an OGID, normalised for analysis
 */
export function score_grid_available(position_id) {
    const state = doubler_state(position_id);
    return Boolean(state) && state.cubeOwner !== "opponent";
}

/**
 * The position's own score, from the doubler's side, where it falls in the
 * grid: `{away1, away2}` (doubler, taker), or null at money or outside it.
 *
 * @param {string} position_id
 */
export function score_grid_current(position_id) {
    const state = doubler_state(position_id);
    if (!state || !GRID_AWAYS.includes(state.away1) || !GRID_AWAYS.includes(state.away2)) return null;
    return { away1: state.away1, away2: state.away2 };
}

/** An engine cube read, named: ND is no double with a take. */
function action_of(cube) {
    if (cube.should_double) return cube.should_take ? "double_take" : "double_pass";
    return cube.should_take ? "no_double" : "too_good";
}

const round4 = (x) => Math.round(x * 1e4) / 1e4;

/** The levels a cell can be rolled out at, by the names the panel gives them. */
export const GRID_ROLLOUTS = { truncated2: "2T", truncated3: "3T" };

function dead_cell(away1, away2, level) {
    return { away1, away2, dead: true, action: null, nd: null, dt: null, dp: null, level };
}

/** One cell, from a state `doubler_state` gave, with a grid. */
function read_cell(engine, state, away1, away2, { ply, level, threads }) {
    const rollout = level ? GRID_ROLLOUTS[level] : null;
    if (level && !rollout) throw new Error(`a score grid is rolled out at truncated2 or truncated3, not ${level}`);
    const named = level ?? `${ply}ply`;
    if (state.cubeValue >= away1) return dead_cell(away1, away2, named);
    const cube = engine.cube({
        board: state.board, cube_value: state.cubeValue,
        cube_owner: state.cubeOwner === "dead" ? "centered" : state.cubeOwner,
        away1, away2, is_crawford: false, jacoby: false, beaver: false,
    }, rollout ? { level: rollout, threads } : { ply, threads });
    return {
        away1, away2, dead: false, action: action_of(cube),
        nd: round4(cube.equity_nd), dt: round4(cube.equity_dt), dp: round4(cube.equity_dp),
        level: named,
    };
}

function grid_state(position_id, away1, away2) {
    for (const away of [away1, away2]) {
        if (away !== undefined && !GRID_AWAYS.includes(away)) throw new Error(`a score grid is 2- to 7-away, not ${away}`);
    }
    const state = doubler_state(position_id);
    return !state || state.cubeOwner === "opponent" ? null : state;
}

/**
 * One row of the grid: the doubler `away1` away, against the taker at each of
 * `GRID_AWAYS`, at `ply`.
 *
 * A cell whose cube is already worth the doubler's match -- the cube at 4 with
 * them 4-away -- has nothing to double for, and is `dead` with no action.
 *
 * @param {object} engine  an `@gammonview/engine` engine
 * @param {string} position_id  an OGID, normalised for analysis
 * @param {number} away1  the doubler's score, one of `GRID_AWAYS`
 * @param {object} [options]  `ply` (default 3), `threads`
 * @returns {{away1: number, away2: number, dead: boolean, action: string|null,
 *   nd: number|null, dt: number|null, dp: number|null, level: string}[]|null}
 *   Equities are the doubler's, normalized as the panel shows them; `level`
 *   is what read them ("3ply", "truncated2"). Null where the position has no
 *   grid.
 */
export function score_grid_row(engine, position_id, away1, { ply = 3, threads = 1 } = {}) {
    const state = grid_state(position_id, away1);
    if (!state) return null;
    return GRID_AWAYS.map((away2) => read_cell(engine, state, away1, away2, { ply, threads }));
}

/**
 * One cell of the grid, rolled out: the upgrade, read a cell at a time since
 * a cell is seconds. At `level` "truncated2" (SR+) or "truncated3" (SR++) --
 * the cube rollouts the analysis panel upgrades to -- or at `ply` without one.
 * On one thread an SR+ cell is about six seconds and an SR++ cell twenty to
 * thirty; threads divide both.
 *
 * @param {object} engine
 * @param {string} position_id
 * @param {number} away1  the doubler's score
 * @param {number} away2  the taker's score
 * @param {object} [options]  `level`, `ply` (default 3), `threads`
 * @returns {object|null}  a cell, as `score_grid_row`'s; null where there is no grid
 */
export function score_grid_cell(engine, position_id, away1, away2, { level = null, ply = 3, threads = 1 } = {}) {
    const state = grid_state(position_id, away1, away2);
    return state ? read_cell(engine, state, away1, away2, { ply, level, threads }) : null;
}

/**
 * The position at another score, as an OGID: the same board, cube and dice,
 * in a 7-point match with the doubler `away1` away and the taker `away2`,
 * no Crawford game. What a page sends to an engine that takes a whole
 * position rather than a score -- the desktop helper, through the relay -- so
 * that its reply (`analyze_position`'s) can be read by `cell_from_analysis`.
 * Null where the position has no grid.
 *
 * @param {string} position_id  an OGID, normalised for analysis
 * @param {number} away1  the doubler's score
 * @param {number} away2  the taker's
 */
export function score_grid_position(position_id, away1, away2) {
    if (!grid_state(position_id, away1, away2)) return null;
    const state = parseOgid(position_id);
    // A double already offered was made by `color`; otherwise the doubler is on roll.
    const doubler_is_white = state.gameState === "D" ? state.color === "W" : state.moverIsWhite;
    const parts = position_id.split(":");
    while (parts.length < 9) parts.push(parts.length === 5 ? "IW" : "0");
    const [white, black] = doubler_is_white ? [away1, away2] : [away2, away1];
    parts[6] = String(MATCH_LENGTH - white);
    parts[7] = String(MATCH_LENGTH - black);
    parts[8] = String(MATCH_LENGTH);
    return parts.join(":");
}
const MATCH_LENGTH = 7;

/**
 * A cell from a whole-position reply (`analyze_position`'s shape, or
 * `position_in_bgsage`'s) for the position `score_grid_position` wrote.
 *
 * @param {number} away1
 * @param {number} away2
 * @param {object} analysis  the reply, with its `cube`
 * @param {string} level  what was asked for, which names the cell's read
 */
export function cell_from_analysis(away1, away2, analysis, level) {
    const cube = analysis?.cube;
    if (analysis?.kind !== "cube" || !cube) throw new Error("the reply is not a cube decision");
    return {
        away1, away2, dead: false,
        action: action_of({ should_double: cube.correct_action === "double", should_take: cube.correct_response === "take" }),
        nd: cube.no_double_equity, dt: cube.double_take_equity, dp: cube.double_pass_equity,
        level,
    };
}

/** Whether a cell has nothing to double for, without asking anything. */
export function score_grid_dead(position_id, away1) {
    const state = doubler_state(position_id);
    return Boolean(state) && state.cubeValue >= away1;
}
