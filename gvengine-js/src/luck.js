// Luck measured by bgsage in a browser, as `POST /luck` measures it.
//
// A page that fills in luck walks a match and asks an engine for each roll's
// luck (gammonview's `fill_luck_in_browser`). This is that interface over the
// browser engine (`engine.js`), and its arithmetic is `gvanalysis.game_eval._compute_luck` line for line:
//
//   * a roll's luck is the 1-ply equity it reached, less the 1-ply average
//     over all 21 rolls, weighted 1 for a double and 2 otherwise;
//   * a roll with no legal play counts at the analysis's own best equity for
//     the roll that came (`hint`), or 0 without one;
//   * 1-ply reads a terminal win -- the mover borne off -- as -1.0, so such a
//     roll is corrected to `hint`, but only when the board really is a win;
//   * a result more than 1.5 from `hint` is that same error leaking through,
//     and is no value at all rather than a wrong one;
//   * the opening roll is measured against the score instead (`baseline`).
//
// So a match filled here and one filled on the server get the same numbers,
// not merely correlated ones -- which is what takes `/luck` off the server.

import { parseOgid } from "@gammonview/gvformat/ogid.js";

/** The starting position, as an OGID. Only its board is read (`board_key`). */
const STARTING_OGID = "11ccccchhhjjjjj:66666888dddddoo:N0N::B::0:0:0:0";

/** The 21 rolls and their weights out of 36 (`_DICE_PAIRS`). */
const ROLLS = [];
for (let d1 = 1; d1 <= 6; d1++) for (let d2 = d1; d2 <= 6; d2++) ROLLS.push([d1, d2, d1 === d2 ? 1 : 2]);

const round4 = (x) => Math.round(x * 1e4) / 1e4;

/**
 * `_compute_luck`, over a position rather than an id: the roll's luck and the
 * pre-roll equity it was measured from, or null where the engine cannot say.
 * A match analysis needs both (`game_eval` turns the pair into an MWC luck),
 * where a plain luck fill needs only the first.
 *
 * @param {object} engine  an engine from `create_engine`
 * @param {object} position  the mover-frame board and the cube and score state
 *   (`board`, `cube_value`, `cube_owner`, `away1`, `away2`, `is_crawford`,
 *   `jacoby`, `beaver`); `dice` is ignored
 * @param {number} d1
 * @param {number} d2
 * @param {object} [options]
 * @param {number|null} [options.baseline]  the opening roll's reference
 * @param {number|null} [options.hint]  the analysis's best equity for the roll
 * @returns {{luck: number, preroll: number}|null}
 */
export function roll_luck(engine, position, d1, d2, { baseline = null, hint = null } = {}) {
    const best = (a, b) => engine.checker({ ...position, dice: [a, b] }, { ply: 1 }).moves;

    if (baseline != null) {
        let moves;
        try { moves = best(d1, d2); } catch { return null; }
        return { luck: round4((moves.length ? moves[0].equity : 0) - baseline), preroll: round4(baseline) };
    }

    // The 21 rolls in one call, which the engine shares out one roll to a
    // thread (`rolls`): each roll's best 1-ply play, its equity and the top of
    // its board, in ROLLS order -- the same answers 21 1-ply searches give.
    let sweep;
    try { sweep = engine.rolls(position).rolls; } catch { return null; }
    const actual = `${Math.min(d1, d2)}${Math.max(d1, d2)}`;
    let total = 0;
    let reached = null;
    ROLLS.forEach(([a, b, weight], k) => {
        const roll = sweep[k];
        let eq = roll.equity ?? (hint ?? 0);
        if (eq < -0.9 && hint != null && hint > 0.5 && roll.equity != null && roll.top <= 0) {
            eq = hint;
        }
        total += weight * eq;
        if (`${a}${b}` === actual) reached = eq;
    });
    if (reached == null) return null;
    if (hint != null && Math.abs(reached - hint) > 1.5) return null;
    return { luck: round4(reached - total / 36), preroll: round4(total / 36) };
}

/**
 * The luck interface `fill_luck_in_browser` drives, over `engine`.
 *
 * @param {object} engine  an engine from `create_engine`
 * @returns {{ready: Function, starting_position: Function, luck: Function}}
 */
export function bgsage_luck(engine) {
    return {
        ready: async () => {},
        starting_position: () => STARTING_OGID,

        /**
         * @param {string} ogid  the position before the roll
         * @param {number} d1
         * @param {number} d2
         * @param {object} [options]
         * @param {number|null} [options.baseline]  the opening roll's reference
         * @param {number|null} [options.hint]  the analysis's best equity for the roll
         * @param {boolean} [options.jacoby]  the match's money rules
         * @param {boolean} [options.beaver]
         * @returns {number|null}
         */
        luck(ogid, d1, d2, { baseline = null, hint = null, jacoby = false, beaver = false } = {}) {
            let state;
            try {
                state = parseOgid(ogid);
            } catch {
                return null;
            }
            const position = {
                board: state.board,
                cube_value: state.cubeValue,
                cube_owner: state.cubeOwner === "dead" ? "centered" : state.cubeOwner,
                away1: state.away1, away2: state.away2, is_crawford: Boolean(state.crawford),
                jacoby, beaver,
            };
            return roll_luck(engine, position, d1, d2, { baseline, hint })?.luck ?? null;
        },
    };
}
