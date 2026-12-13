// One position, analysed by bgsage in a browser, in the shape `POST /position`
// answers in.
//
// The service and the desktop helper both answer with
// `gvanalysis.analyze_position`; this is that function's twin for the WASM
// build of the same engine (this package's `engine.js`).
// It is written to match it step for step -- which decision an OGID poses
// (`state_from_ogid`), how a play is named and split into steps
// (`_alternatives`, through gvformat's own `_notationToSteps`), how a cube
// action is spelled (`_cube`), the rounding -- so that nothing downstream can
// tell the two replies apart except by the two fields this adds:
//
//   * `reader: "browser-bgsage"`, so the panel can say where the numbers came
//     from, and a cache can keep them apart from the service's;
//   * `trimmed: true`, because the checker search is the engine's trimmed one:
//     every play at 1-ply, up to 16 at 2-ply, up to five at 3-ply, the top two
//     always at 3-ply. Each row's `eval_level` says which depth its own number
//     is from, the way a row upgraded to 2T already does.
//
// The numbers at a given depth are the service's to float precision; the
// engine's parity tests hold it to that. What is *not* the service's is which
// rows got which depth.
//
// Pure: the engine is passed in. A page's worker keeps one; the tests drive
// the real one over `dist/`.

import { parseOgid } from "@gammonview/gvformat/ogid.js";
import { canonicalNotation } from "@gammonview/gvformat/notation.js";
import { _flipBoard, _notationToSteps, fitAlternativeSteps } from "@gammonview/gvformat/export.js";

/** The board of `ogid` from the side of the player `mover_is_white` names. */
function mover_board(ogid, mover_is_white) {
    const state = parseOgid(ogid);
    return state.moverIsWhite === mover_is_white ? state.board.slice() : _flipBoard(state.board);
}

/** Where the analyzer's first read is made: the service's own default. */
export const BGSAGE_POSITION_LEVEL = "3ply";
const PLY = 3;

/** The rollout levels, as the service names them, and as the engine does. */
const ROLLOUTS = { truncated2: "2T", truncated3: "3T" };

/** The shallow levels, searched in full: cheap enough that trimming buys nothing. */
const SHALLOW = { "1ply": 1, "2ply": 2 };

/** As many alternatives as the service sends (`MAX_ALTERNATIVES`). */
const MAX_ALTERNATIVES = 50;

/** What `reader` says on every reply from here. */
export const BGSAGE_READER = "browser-bgsage";

/** Raised for a position the engine will not read. User-facing. */
export class BgsagePositionError extends Error {
    constructor(message) {
        super(message);
        this.name = "BgsagePositionError";
    }
}

const round4 = (x) => Math.round(x * 1e4) / 1e4;

/** `_probs` then `_probs_to_eval`: the named eval object, four decimals. */
function named_eval(probs) {
    const [win, gammon_win, bg_win, gammon_loss, bg_loss] = probs.map(round4);
    return {
        win, gammon_win, bg_win, gammon_loss, bg_loss,
        equity: round4(win + gammon_win + bg_win - gammon_loss - bg_loss),
    };
}

/** "3-ply" -> "3ply" and "Rollout" -> "rollout", as `_normalize_eval_level` does. */
const level_of = (raw) => (raw === "Rollout" ? "rollout" : String(raw).replace(/^(\d+)-ply$/, "$1ply"));

/** `state_from_ogid`: which decision the id poses, from whose side. */
function analysable_state(position_id) {
    let state = parseOgid(position_id);
    const force_cube = state.isCubeDecision;
    // A pending double was made by `color`, so the board turns onto them.
    if (state.gameState === "D") state = state.flipped();
    return {
        board: state.board,
        dice: force_cube || !(state.die1 && state.die2) ? null : [state.die1, state.die2],
        mover_is_white: state.moverIsWhite,
        cube_value: state.cubeValue,
        // A dead cube has no doubling decision; bgsage reads deadness off the
        // score, so it is analysed as centred.
        cube_owner: state.cubeOwner === "dead" ? "centered" : state.cubeOwner,
        away1: state.away1,
        away2: state.away2,
        is_crawford: Boolean(state.crawford),
    };
}

/**
 * Analyse one position with `engine`, as `POST /position` would.
 *
 * At a rollout `level` -- 2T or 3T -- the decision is read as the service
 * reads it there: a cube decision rolled out, a checker play by bgsage's own
 * rollout analysis (a few plays rolled out, the rest at 2-ply or 1-ply). That
 * is how a note's Analyze button reads, and how the panel upgrades a cube.
 * At "1ply" or "2ply" -- a bot's levels -- every play is searched at that
 * depth, as the service does. Otherwise at 3-ply, a checker play by the
 * trimmed search.
 *
 * @param {object} engine  an engine from `create_engine`
 * @param {string} position_id  an OGID, already normalised by `normalizeForAnalysis`
 * @param {object} [options]  the money rules, both on by default as on the
 *   service; `level`; `threads`, for a threaded build; and `played`, the
 *   position after the play being graded (an OGID), which is then searched at
 *   the read's full depth whatever the cuts made of it -- so a tutor's grade is
 *   measured between two full-depth numbers. A `played` that is not one of the
 *   position's plays is ignored rather than failing the read.
 * @returns {object} the service's reply shape, plus `reader` and `trimmed`
 * @throws {BgsagePositionError}
 */
export function position_in_bgsage(engine, position_id, {
    jacoby = true, beaver = true, level = BGSAGE_POSITION_LEVEL, threads = 1, played = null,
} = {}) {
    const started = Date.now();
    let state;
    try {
        state = analysable_state(position_id);
    } catch {
        throw new BgsagePositionError("This position could not be read.");
    }
    const money = !state.away1 && !state.away2;
    const rollout = ROLLOUTS[level];
    const shallow = SHALLOW[level];
    const position = {
        board: state.board, dice: state.dice ?? undefined,
        cube_value: state.cube_value, cube_owner: state.cube_owner,
        away1: state.away1, away2: state.away2, is_crawford: state.is_crawford,
        jacoby, beaver,
    };
    const reply = {
        position_id,
        kind: state.dice ? "checker" : "cube",
        eval_level: rollout || shallow ? level : BGSAGE_POSITION_LEVEL,
        mover_is_white: state.mover_is_white,
        cube_value: state.cube_value,
        cube_owner: state.cube_owner,
        away1: state.away1,
        away2: state.away2,
        is_crawford: state.is_crawford,
        jacoby: Boolean(jacoby) && money,
        beaver: Boolean(beaver) && money,
        dice: state.dice,
        reader: BGSAGE_READER,
    };

    // Only the searches that cut can leave a play shallow, so only they need it.
    let graded = null;
    if (played && state.dice && !shallow) {
        try { graded = mover_board(played, state.mover_is_white); } catch { graded = null; }
    }
    const checker_options = () => (rollout ? { level: rollout, threads }
        : shallow ? { ply: shallow, threads } : { ply: PLY, trimmed: true, threads });
    let answer;
    try {
        if (!state.dice) {
            answer = engine.cube(position, rollout ? { level: rollout, threads } : { ply: shallow ?? PLY, threads });
        } else {
            try {
                answer = engine.checker(position, { ...checker_options(), ...(graded ? { played: graded } : {}) });
            } catch (e) {
                if (!graded || !/not a legal play/.test(e?.message ?? "")) throw e;
                answer = engine.checker(position, checker_options());
            }
        }
    } catch {
        throw new BgsagePositionError("This position could not be analyzed in your browser.");
    }

    if (state.dice) {
        const [d1, d2] = state.dice;
        const options = answer.moves.slice(0, MAX_ALTERNATIVES).map((m) => ({
            notation: canonicalNotation(state.board, m.board, d1, d2),
            equity: round4(m.equity),
            probs: m.probs,
            eval_level: level_of(m.eval_level),
        }));
        const best = options.length ? options[0].equity : 0;
        reply.alternatives = options.map((o) => ({
            move: fitAlternativeSteps(
                _notationToSteps(o.notation, state.mover_is_white, d1, d2, state.board),
                o.notation, state.mover_is_white, d1, d2),
            notation: o.notation,
            equity: o.equity,
            is_played: false,
            diff: round4(o.equity - best),
            eval: named_eval(o.probs),
            eval_level: o.eval_level,
        }));
        if (!rollout && !shallow) reply.trimmed = true;
    } else {
        reply.cube = {
            correct_action: answer.should_double ? "double" : "no_double",
            correct_response: answer.should_take ? "take" : "pass",
            no_double_equity: round4(answer.equity_nd),
            double_take_equity: round4(answer.equity_dt),
            double_pass_equity: round4(answer.equity_dp),
            eval: named_eval(answer.probs),
            // "rollout", as the service says for 2T and 3T alike.
            eval_level: rollout ? "rollout" : level_of(answer.eval_level),
            is_beaver: Boolean(answer.is_beaver),
            // A rollout's standard errors, as `_cube_se` reports them (the
            // engine here reports no doubling-gap SE, so that one never shows).
            ...cube_se(answer),
        };
    }
    reply.elapsed = round4((Date.now() - started) / 1000);
    return reply;
}

/** `_cube_se`: a rollout's standard errors on the two cubeful equities it
 *  measures, where the engine gave them; nothing for an n-ply read. */
function cube_se(answer) {
    const out = {};
    for (const [key, field] of [["no_double_se", "equity_nd_se"], ["double_take_se", "equity_dt_se"],
                                ["double_gap_se", "equity_double_gap_se"]]) {
        const se = answer[field];
        if (se != null) out[key] = round4(Number(se));
    }
    return out;
}

/**
 * Named plays of a checker decision rolled out at `level` ("truncated2" or
 * "truncated3"), as `POST /position/moves` answers: the same rows,
 * `{notation, equity, cubeless_equity, eval, eval_level: "rollout", se}`, and
 * the same numbers -- the engine rolls out each post-move board through the
 * very call the service makes, on the same seeded dice.
 *
 * @param {object} engine  an engine from `create_engine`
 * @param {string} position_id  an OGID posing a checker play
 * @param {string[]} notations  plays as `position_in_bgsage` names them
 * @param {string} level
 * @param {object} [options]  `jacoby`, `beaver`, `threads`
 * @throws {BgsagePositionError}
 */
export function moves_in_bgsage(engine, position_id, notations, level, {
    jacoby = true, beaver = true, threads = 1,
} = {}) {
    const started = Date.now();
    const rollout = ROLLOUTS[level];
    if (!rollout) throw new BgsagePositionError(`Moves are upgraded to 2T or 3T, not ${level}.`);
    let state;
    try {
        state = analysable_state(position_id);
    } catch {
        throw new BgsagePositionError("This position could not be read.");
    }
    if (!state.dice) throw new BgsagePositionError("This position poses a cube decision, not a checker play.");
    const [d1, d2] = state.dice;
    const position = {
        board: state.board, dice: state.dice,
        cube_value: state.cube_value, cube_owner: state.cube_owner,
        away1: state.away1, away2: state.away2, is_crawford: state.is_crawford,
        jacoby, beaver,
    };
    // Every legal play, named the way the read named its rows: a 1-ply pass
    // is the cheapest way to have the engine list them. Named under both
    // orders of the dice, because the order moves the hit mark (`7/1 6/1*`
    // rolling 5-6 is `7/1* 6/1` rolling 6-5) and the id has been normalised
    // high die first while a match row keeps the dice as they were recorded.
    const by_name = new Map();
    for (const m of engine.checker(position, { ply: 1 }).moves) {
        for (const [a, b] of [[d1, d2], [d2, d1]]) {
            const name = canonicalNotation(state.board, m.board, a, b);
            if (!by_name.has(name)) by_name.set(name, m.board);
        }
    }
    const boards = notations.map((n) => {
        const b = by_name.get(n);
        if (!b) throw new BgsagePositionError(`${n} is not a legal move for this position.`);
        return b;
    });
    let answer;
    try {
        answer = engine.rollout(position, boards, { level: rollout, threads });
    } catch {
        throw new BgsagePositionError("These moves could not be analyzed in your browser.");
    }
    return {
        position_id,
        eval_level: level,
        moves: answer.moves.map((m, i) => ({
            notation: notations[i],
            equity: round4(m.equity),
            cubeless_equity: round4(m.cubeless_equity),
            eval: named_eval(m.probs),
            eval_level: "rollout",
            se: round4(m.se),
        })),
        elapsed: round4((Date.now() - started) / 1000),
        reader: BGSAGE_READER,
    };
}
