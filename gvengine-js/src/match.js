// A whole match, analysed by bgsage in a browser, as the service analyses it.
//
// `gvanalysis.match.analyze_ogxm` turns an OGXM document into the analysis
// `data` dict (`summary` + `games[].moves[]`) and `analyze_file` turns that into
// an analyzed `.gvab`. This is their twin for the WASM build of the same engine
// (`engine.js`), for the presets without a middle tier -- Quick, Fast, Deep
// and Deep+ (`PRESETS`) -- and it is written to give the same
// answer, field for field. Both ends are tied together by
// `test/match.test.mjs`, which holds this to fixtures the service made.
//
// What is ported, by Python name:
//
//   * `match.analyze_ogxm`, its serial branch: the summary, the per-game
//     collation and the progress callback;
//   * `ogxm_reconstructor.reconstruct_decisions_from_ogxm`, which turns plies
//     back into the decisions an engine is asked about;
//   * `game_eval.evaluate_game`, `_eval_checker_decision`, `_eval_cube_decision`,
//     `_eval_resign_decision`, `_compute_luck` (as `luck.roll_luck`),
//     `_opening_baseline`, `_collate_game` and the trivial-cube rules;
//   * the two-pass route: a screen at the first pass, and the second pass on
//     an error the screen sizes above `error_threshold` -- at 3-ply (Fast), or
//     as `checker_eval._rollout_seeded`'s 2T rollout of the screen's best, its
//     close runner-up and the played move (Deep+).
//
// And what is not, because no ported preset reaches it: the middle tier and
// its `close_threshold` (world_class's 4-ply on a near-tie), and a cube level
// of its own. A preset is a small record (`PRESETS`) and an analyzer is a tier
// (`{ ply }` or `{ rollout }`).
//
// `post_move_analytics` -- the engine's `post_move` -- sizes the two plays the
// move list cannot: a played board that is not among the legal plays (an
// illegal play, which about one recorded play in a hundred is), and a played
// move that came back shallower than the best (which forcing it into every
// stage all but rules out). Both as the Python does, illegal plays marked and
// kept out of PR.
//
// What cannot be the service's, in `analyze_gvab_bgsage`'s output: `analysis_id`
// and `timestamp` (the writer's and the analysis's clock), and `engine_build`,
// which says what ran it: here "gammonview browser bgsage", not the service's
// `gammonview/<version>`. `model_id` and `model_name` are the service's own,
// since the same engine at the same version produced the numbers.
//
// Pure but for the engine, which is passed in: a page's worker keeps one, and
// the tests drive the real one over `dist/`.

import { canonicalNotation } from "@gammonview/gvformat/notation.js";
import { _flipBoard, variantOpeningP1, toOgxmJson } from "@gammonview/gvformat/export.js";
import { _absoluteToP1, _applyMovesP1 } from "@gammonview/gvformat/reader.js";
import { capPointsWon } from "@gammonview/gvformat/binary.js";
import { boardProblems } from "@gammonview/gvformat/legality.js";
import { eq2mwc, mwc2eq, scoreMwc } from "@gammonview/gvformat/met.js";
import { roll_luck } from "./luck.js";

/** The producer, as `match.model_id()` names it: the engine, its exact version,
 *  and that gammonview's analysis layer shaped the answer. */
export function bgsage_model_id(bgsage) {
    return `gv-bgsage/${bgsage}`;
}
/** `match.DISPLAY_NAME`. */
export const BGSAGE_MODEL_NAME = "GammonView bgsage";
/** `analysis_info.engine_build`: what drove the engine. Honest where the
 *  service's is `gammonview/<version>`. */
export const BGSAGE_ENGINE_BUILD = "gammonview browser bgsage";

/** `match.ROLLOUT_LEVELS`: the settings behind each truncated level, as a
 *  summary states them. Deep never rolls out, but the summary always carries it. */
const ROLLOUT_LEVELS = {
    truncated1: { trials: 72, truncation_depth: 5, move_ply: 1, seed: "42" },
    truncated2: { trials: 360, truncation_depth: 7, move_ply: 2, seed: "42" },
    truncated3: { trials: 360, truncation_depth: 7, move_ply: 3, seed: "42" },
};

/** A built-in preset as `analyze_ogxm` unpacks it. A single pass judges every
 *  decision at `first_pass`, nothing escalated, so its two thresholds are 0. A
 *  two-pass preset screens at `first_pass` and sizes an error at
 *  `second_pass`. None of these has a middle tier or a cube level of its own:
 *  those are world_class's, which is not ported. */
const preset = (label, first_pass, second_pass = null, error_threshold = { checker: 0, cube: 0 }) => ({
    label, first_pass, second_pass,
    first_pass_cube: null, second_pass_cube: null,
    mid_pass_checker: null, mid_pass_cube: null,
    close_threshold_checker: null, close_threshold_cube: null,
    error_threshold_checker: second_pass ? error_threshold.checker : 0,
    error_threshold_cube: second_pass ? error_threshold.cube : 0,
    resign_errors: false,
});

/** `presets._BUILTIN_SPECS`, at the revisions this port reproduces. */
export const PRESETS = {
    very_quick: preset("very_quick@1", "2ply"),
    // error_threshold 0: any disagreement earns the 3-ply look.
    fast: preset("fast@2", "2ply", "3ply"),
    deep: preset("deep@2", "3ply"),
    // world_class's thresholds: checker errors over 0.02, any wrong cube action.
    deep_plus: preset("deep_plus@1", "3ply", "truncated2", { checker: 0.02, cube: 0 }),
};

/** `game_eval._LEVEL_DISPLAY`, for the levels a rollout row is labelled with. */
const LEVEL_DISPLAY = { truncated1: "1T", truncated2: "2T", truncated3: "3T" };

/** The engine's name for a rollout level. */
const ENGINE_ROLLOUT = { truncated2: "2T", truncated3: "3T" };

/** `checker_eval.ROLLOUT_RUNNER_UP_WINDOW`: a seeded rollout tier rolls out the
 *  seed's runner-up too when it is this close to the best. */
const ROLLOUT_RUNNER_UP_WINDOW = 0.02;

const LEVEL_PLY = { "1ply": 1, "2ply": 2, "3ply": 3, "4ply": 4 };

/** The checker spread under which a play is no decision (`_CHECKER_SPREAD_EPS`). */
const CHECKER_SPREAD_EPS = 1e-4;

/** The starting position, in the mover's frame (`bgsage.STARTING_BOARD`). */
const STARTING_BOARD = [0, -2, 0, 0, 0, 0, 5, 0, 3, 0, 0, 0, -5, 5, 0, 0, 0, -3, 0, -5, 0, 0, 0, 0, 2, 0];

/** Raised for a match the engine cannot analyse (`UnsupportedMatch`). User-facing. */
export class BgsageUnsupported extends Error {
    constructor(message) {
        super(message);
        this.name = "BgsageUnsupported";
    }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Python's `round(x, n)`: the correctly rounded decimal, half to even on an
 *  exact tie. `toFixed` is exact too, but breaks a tie upward. */
function py_round(x, n) {
    if (!Number.isFinite(x)) return x;
    const exact = Math.abs(x).toFixed(n + 25);
    const kept = exact.slice(0, -25);
    if (/^50*$/.test(exact.slice(-25)) && Number(kept.at(-1)) % 2 === 0) {
        return x < 0 ? -Number(kept) : Number(kept);
    }
    return Number(x.toFixed(n));
}

const same_board = (a, b) => a.length === b.length && a.every((n, i) => n === b[i]);

/** `_probs_list`: win, gammon win, backgammon win, gammon loss, backgammon loss. */
const probs_list = (p) => p.map((x) => py_round(Number(x), 3));

/** `_eq2mwc`: a cubeful equity as a match winning chance; null for money. */
function eq_to_mwc(equity, away1, away2, cube_value, is_crawford) {
    if (away1 <= 0 || away2 <= 0) return null;
    return py_round(eq2mwc(Number(equity), away1, away2, cube_value, Boolean(is_crawford)), 4);
}

/** `_trivial_cube`. */
const trivial_cube = (nd, dt, dp) => (
    Math.abs(nd - Math.min(dt, dp)) < 0.001
    || (nd - dt) > 0.200
    || (nd - dp) > 0.200
    || (nd < -0.900 && dt < -0.900)
);

/** `_trivial_take_pass`. */
const trivial_take_pass = (dt, dp) => Math.abs(dt - dp) < 0.001;

/** `_opening_baseline`: the equity the opening roll is measured against, the
 *  pre-game MWC in this ply's equity frame. No engine calls. */
const opening_baseline = (away1, away2, cube_value, is_crawford) => mwc2eq(
    scoreMwc(away1, away2, is_crawford), away1, away2, cube_value, is_crawford);

/** `_board_p1`: a mover-frame board in the fixed Player-1 (White) frame. */
const board_p1 = (board, mover_is_p1) => (mover_is_p1 ? [...board] : _flipBoard(board));

function abort_if_cancelled(signal) {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
}

// ---------------------------------------------------------------------------
// Reconstruction: plies back into decisions (ogxm_reconstructor)
// ---------------------------------------------------------------------------

/** `_game_start_scores`: each game's [white, black] score at its start. */
function game_start_scores(games, match_length, score_start) {
    const out = [];
    let w = score_start ? Number(score_start[0] || 0) : 0;
    let b = score_start ? Number(score_start[1] || 0) : 0;
    for (const g of games) {
        out.push([w, b]);
        if (g.winner === 0) w += capPointsWon(g.points_won ?? 0, w, match_length);
        else if (g.winner === 1) b += capPointsWon(g.points_won ?? 0, b, match_length);
    }
    return out;
}

/** `_mover_frame`: the P1/White board as the mover sees it. */
const mover_frame = (board, is_white) => (is_white ? [...board] : _flipBoard(board));

/** `_cube_owner_rel`: 'W'/'B'/null as the mover's centered/player/opponent. */
function cube_owner_rel(owner_abs, mover_is_white) {
    if (owner_abs == null) return "centered";
    return owner_abs === (mover_is_white ? "W" : "B") ? "player" : "opponent";
}

/** `_away`: (mover, opponent) points away from per-game start scores; 0 for money. */
function away_of(sw, sb, match_length, mover_is_white) {
    if (match_length <= 0) return [0, 0];
    const mover_score = mover_is_white ? sw : sb;
    const opp_score = mover_is_white ? sb : sw;
    return [Math.max(1, match_length - mover_score), Math.max(1, match_length - opp_score)];
}

const abs_owner = (code) => (code === 0 ? "W" : code === 1 ? "B" : null);

/** `reconstruct_game_decisions`: the decisions of one game, in ply order.
 *  `legal_boards(board, d1, d2)` lists the boards a roll can reach. */
function reconstruct_game_decisions(game, sw, sb, match_length, player_white, player_black, legal_boards) {
    const crawford = Boolean(game.is_crawford);
    const name = (is_white) => (is_white ? player_white : player_black);

    let board = [...variantOpeningP1(0)];
    // The cube a game opens with (OGXM v2, 5.3): its initial value doubled once
    // per automatic double, held by the owner after them.
    let initial = Number(game.initial_cube_value || 1);
    if (initial < 1 || (initial & (initial - 1))) initial = 1;
    let cube_value = initial * 2 ** Math.max(0, Number(game.auto_doubles || 0));
    let cube_owner_abs = abs_owner(game.initial_cube_owner);
    let any_move_made = false;

    // Pending-double state (captured at the 21 ply, emitted at the take/drop).
    let dbl_board = [];
    let dbl_value = 0;
    let dbl_owner_abs = null;
    let dbl_is_white = false;

    const decisions = [];
    let last = null;          // the ply before this one: [action_id, is_white, moved, [d1, d2]]
    let pending_double = false;

    for (const ply of game.plies || []) {
        const aid = ply.action_id ?? null;
        const is_white = Boolean(ply.color);
        const prev = last;
        last = [aid, is_white, Boolean(ply.moves?.length), [ply.d1, ply.d2]];

        // A set-position ply carrying dice is a restated play: an illegal play
        // no dice ply could encode, written as the board it produced.
        const is_restated_play = aid === 31 && ply.d1 != null;

        if ((aid != null && aid >= 0 && aid <= 20) || is_restated_play) {          // checker move
            const [away_m, away_o] = away_of(sw, sb, match_length, is_white);
            const owner_rel = cube_owner_rel(cube_owner_abs, is_white);
            const board_mover = mover_frame(board, is_white);

            // Implicit "no-double": the mover had cube access and rolled instead.
            // Not before the opening roll, not in Crawford, not on a dead cube.
            const dead_cube = match_length > 0 && cube_value >= away_m;
            if (any_move_made && (owner_rel === "centered" || owner_rel === "player")
                && !crawford && !dead_cube) {
                decisions.push({
                    kind: "cube",
                    board: board_mover,
                    cube_value,
                    cube_owner: owner_rel,
                    doubled: false,
                    response: null,
                    doubler: name(is_white),
                    responder: null,
                    is_doubler_p1: is_white,
                    away1: away_m,
                    away2: away_o,
                    is_crawford: crawford,
                });
            }

            const moves = ply.moves || [];
            const new_board = is_restated_play
                ? _absoluteToP1([...(ply.set_position || new Array(26).fill(0))])
                : _applyMovesP1(board, moves, is_white);
            const dec = {
                kind: "checker",
                board: board_mover,
                dice: [ply.d1, ply.d2],
                board_played: mover_frame(new_board, is_white),
                cube_value,
                cube_owner: owner_rel,
                player: name(is_white),
                is_p1: is_white,
                away1: away_m,
                away2: away_o,
                is_crawford: crawford,
                // A restated play is not a dance: there were legal moves, the
                // player just made none of them.
                no_legal: !moves.length && !is_restated_play,
            };
            // The ply's own steps are the authoritative record of the play.
            if (moves.length) dec.move_steps = moves.map((m) => ({ ...m }));
            decisions.push(dec);
            board = new_board;
            any_move_made = true;
        } else if (aid === 21) {                                    // double offered
            pending_double = true;
            dbl_board = [...board];
            dbl_value = cube_value;
            dbl_owner_abs = cube_owner_abs;
            dbl_is_white = is_white;
            cube_value *= 2;
        } else if (aid === 22 || aid === 23) {                      // take / drop
            pending_double = false;
            const resp_is_white = is_white;                         // the responder is on this ply
            const [away_m, away_o] = away_of(sw, sb, match_length, dbl_is_white);
            decisions.push({
                kind: "cube",
                board: mover_frame(dbl_board, dbl_is_white),
                cube_value: dbl_value,
                cube_owner: cube_owner_rel(dbl_owner_abs, dbl_is_white),
                doubled: true,
                response: aid === 22 ? "take" : "pass",
                doubler: name(dbl_is_white),
                responder: name(resp_is_white),
                is_doubler_p1: dbl_is_white,
                away1: away_m,
                away2: away_o,
                is_crawford: crawford,
            });
            if (aid === 22) cube_owner_abs = resp_is_white ? "W" : "B";   // the taker owns the cube
        } else if (aid === 32) {                                    // beaver: the responder redoubles
            pending_double = false;
            const resp_is_white = is_white;
            const [away_m, away_o] = away_of(sw, sb, match_length, dbl_is_white);
            // The engine has no beaver verdict, so the responder's decision is
            // recorded as the take it implies, and what follows is analysed at
            // the beavered cube.
            decisions.push({
                kind: "cube",
                board: mover_frame(dbl_board, dbl_is_white),
                cube_value: dbl_value,
                cube_owner: cube_owner_rel(dbl_owner_abs, dbl_is_white),
                doubled: true,
                response: "take",
                played: "beaver",
                doubler: name(dbl_is_white),
                responder: name(resp_is_white),
                is_doubler_p1: dbl_is_white,
                away1: away_m,
                away2: away_o,
                is_crawford: crawford,
            });
            cube_value = dbl_value * 4;
            cube_owner_abs = resp_is_white ? "W" : "B";
        } else if (aid === 33) {                                    // raccoon: the doubler redoubles
            cube_value = dbl_value * 8;
            cube_owner_abs = is_white ? "W" : "B";
        } else if (aid === 36) {                                    // cube set by hand
            cube_value = Number(ply.cube_value || cube_value);
            cube_owner_abs = abs_owner(ply.cube_owner);
        } else if (aid === 31) {                                    // set position, no dice
            board = _absoluteToP1([...(ply.set_position || new Array(26).fill(0))]);
        } else if (aid === 27 || aid === 28) {                      // an accepted resignation
            // Judged from what the record says the players could see: after a
            // play or a dance a pre-roll position; after a roll that had a legal
            // play left unplayed, that roll.
            if (!pending_double && prev !== null && prev[0] != null && prev[0] >= 0 && prev[0] <= 20) {
                const [, prev_white, moved, [d1, d2]] = prev;
                let roller_white = !prev_white;
                let dice = null;
                if (!moved && d1 && d2) {
                    const seen = mover_frame(board, prev_white);
                    if (legal_boards(seen, d1, d2).some((b) => !same_board(b, seen))) {
                        roller_white = prev_white;
                        dice = [d1, d2];
                    }
                }
                const [away_r, away_o] = away_of(sw, sb, match_length, roller_white);
                decisions.push({
                    kind: "resign",
                    board: mover_frame(board, roller_white),
                    dice,
                    cube_value,
                    cube_owner: cube_owner_rel(cube_owner_abs, roller_white),
                    away1: away_r,
                    away2: away_o,
                    is_crawford: crawford,
                    resigner: name(is_white),
                    acceptor: name(!is_white),
                    is_resigner_p1: is_white,
                    resigner_on_roll: roller_white === is_white,
                    points: Number(game.points_won || 0),
                });
            }
        }
        // other terminals (24-26, 29, 30): no decision.
    }
    return decisions;
}

/** `reconstruct_game_result`: the result dict an OGXM game encodes, or null for
 *  an unfinished one. */
function reconstruct_game_result(game, player_white, player_black) {
    const winner = game.winner;
    if (winner !== 0 && winner !== 1) return null;
    const aids = (game.plies || []).map((p) => p.action_id);
    let type = "normal";
    if (aids.includes(23)) type = "pass";
    else if (aids.includes(29)) type = "forfeit";
    else if (aids.some((a) => a === 27 || a === 28)) type = "resign";
    return { winner: winner === 0 ? player_white : player_black, points: game.points_won ?? null, type };
}

/** `reconstruct_decisions_from_ogxm`: every game's decisions, in game order. */
function reconstruct_decisions_from_ogxm(ogxm, legal_boards) {
    if (Number(ogxm.variant || 0) !== 0) {
        throw new BgsageUnsupported(
            "This match is a backgammon variant (nackgammon, hypergammon or "
            + "longgammon); the engine plays backgammon only, so it cannot be analyzed.");
    }
    const match_length = Number(ogxm.match_length || 0);
    const player_white = ogxm.player_white || "White";
    const player_black = ogxm.player_black || "Black";
    const games = ogxm.games || [];
    const starts = game_start_scores(games, match_length, ogxm.score_start);
    return games.map((game, i) => ({
        decisions: reconstruct_game_decisions(
            game, starts[i][0], starts[i][1], match_length, player_white, player_black, legal_boards),
        game_result: reconstruct_game_result(game, player_white, player_black),
        is_crawford: Boolean(game.is_crawford),
        sw: starts[i][0],
        sb: starts[i][1],
    }));
}

// ---------------------------------------------------------------------------
// Evaluation (game_eval)
// ---------------------------------------------------------------------------

/** `_DecResult`: what one decision contributes, before collation. */
function new_result() {
    return {
        entries: [],
        p1_err: 0, p1_dec: 0, p1_cube_dec: 0, p1_luck: 0, p1_luck_mwc: 0, p1_luck_count: 0,
        p2_err: 0, p2_dec: 0, p2_cube_dec: 0, p2_luck: 0, p2_luck_mwc: 0, p2_luck_count: 0,
        illegal_moves: 0,
        pending_cube: null,
    };
}

/** `_EvalCtx.rules`: the money rules for one decision's engine calls. Match
 *  play has neither. */
function rules(ctx, dec) {
    const money = !dec.away1 && !dec.away2;
    return { jacoby: ctx.jacoby && money, beaver: ctx.beaver && money };
}

/** The engine's reading of a decision's position, dice aside. */
function position_of(ctx, dec) {
    return {
        board: dec.board,
        cube_value: dec.cube_value,
        cube_owner: dec.cube_owner,
        away1: dec.away1,
        away2: dec.away2,
        is_crawford: dec.is_crawford,
        ...rules(ctx, dec),
    };
}

/** `_require_playable`: refuse a board that could not be a real position. The
 *  Python guards a C++ engine that would crash on one; the WASM one would
 *  answer nonsense, so the check stays. */
function require_playable(dec, ctx, game_number) {
    let problems = boardProblems(dec.board);
    if (dec.board_played) problems = problems.concat(boardProblems(dec.board_played));
    if (!problems.length) return;
    let where = `game ${game_number}`;
    if (dec.player) where += `, ${dec.player}`;
    if (dec.dice && dec.dice[0]) where += `'s ${dec.dice[0]}-${dec.dice[1]}`;
    throw new BgsageUnsupported(
        `${where}: this ply replays to a position that cannot exist (${problems.join("; ")}). `
        + "The match file's moves are corrupt -- re-import it from the original file.");
}

/** A cube decision at one tier: `{ply}` or `{rollout}`. */
function cube_at(ctx, dec, tier) {
    return ctx.engine.cube(position_of(ctx, dec),
        tier.rollout ? { level: ENGINE_ROLLOUT[tier.rollout] } : { ply: tier.ply });
}

/** `_eval_cube_decision`: one `cube_action` serves the doubler and the responder.
 *  A two-pass preset screens with its first pass and goes to the second only
 *  where a side played wrong by more than the cube error margin. No ported
 *  preset has a cube middle tier, so nothing is borderline. */
function eval_cube_decision(dec, ctx) {
    require_playable(dec, ctx, ctx.game.game_number);
    const res = new_result();
    let nd, dt, dp, full_result;
    let cube_upgraded = false;
    try {
        const cheap_result = cube_at(ctx, dec, ctx.screen ?? ctx.top);
        full_result = cheap_result;
        if (ctx.screen) {
            const played_cube = dec.doubled ? "double" : "no_double";
            const has_resp = dec.doubled && dec.response != null;
            const err_thr = ctx.error_threshold_cube;
            const [nd_b, dt_b, dp_b] = [cheap_result.equity_nd, cheap_result.equity_dt, cheap_result.equity_dp].map(Number);
            const opt = Math.min(dt_b, dp_b) > nd_b ? "double" : "no_double";
            const d_gap = Math.abs(nd_b - Math.min(dt_b, dp_b));
            const r_opt = dt_b <= dp_b ? "take" : "pass";
            const r_gap = Math.abs(dt_b - dp_b);
            const real_error = (played_cube !== opt && d_gap > err_thr)
                || (has_resp && dec.response !== r_opt && r_gap > err_thr);
            if (real_error) {
                full_result = cube_at(ctx, dec, ctx.top);
                cube_upgraded = true;
            }
        }
        nd = Number(full_result.equity_nd);
        dt = Number(full_result.equity_dt);
        dp = Number(full_result.equity_dp);
    } catch {
        return res;                                  // `cube_action error`: nothing to say
    }
    const cube_probs = full_result.probs;

    const optimal = Math.max(nd, Math.min(dt, dp));
    const doubled = dec.doubled;

    // Doubler error
    const actual_d = doubled ? Math.min(dt, dp) : nd;
    const doubler_err = Math.max(0, optimal - actual_d);
    const trivial = trivial_cube(nd, dt, dp);
    const doubler_counts = !(trivial && doubler_err < 0.001);

    if (doubler_counts) {
        if (dec.is_doubler_p1) {
            res.p1_err += doubler_err;
            res.p1_dec += 1;
            res.p1_cube_dec += 1;
        } else {
            res.p2_err += doubler_err;
            res.p2_dec += 1;
            res.p2_cube_dec += 1;
        }
    }

    const optimal_action = Math.min(dt, dp) > nd ? "double" : "no_double";
    const mwc = (eq) => eq_to_mwc(eq, dec.away1, dec.away2, dec.cube_value, dec.is_crawford);
    const cube_dec_entry = {
        cube_value: dec.cube_value,
        equity_no_double: py_round(nd, 4),
        equity_double_take: py_round(dt, 4),
        equity_double_pass: py_round(dp, 4),
        optimal_action,
        player_action: doubled ? "double" : "no_double",
        lost_equity: py_round(doubler_err, 4),
        upgraded: cube_upgraded,
        counted: doubler_counts,
        eval_level: ctx.eval_label(full_result.eval_level),
        // Board at the cube decision (P1/White perspective). Cube actions do not
        // move checkers, so before == after for the OGXM ply.
        board: board_p1(dec.board, dec.is_doubler_p1),
    };
    if (cube_probs != null) cube_dec_entry.probs = probs_list(cube_probs);

    const mwc_nd = mwc(nd);
    const mwc_dt = mwc(dt);
    const mwc_dp = mwc(dp);
    if (mwc_nd !== null) cube_dec_entry.mwc_no_double = mwc_nd;
    if (mwc_dt !== null) cube_dec_entry.mwc_double_take = mwc_dt;
    if (mwc_dp !== null) cube_dec_entry.mwc_double_pass = mwc_dp;
    const opt_mwc = mwc(optimal);
    const act_mwc = mwc(actual_d);
    if (opt_mwc !== null && act_mwc !== null) cube_dec_entry.lost_mwc = py_round(opt_mwc - act_mwc, 4);

    if (doubled) {
        // An actual double is its own move entry.
        res.entries.push({ player: dec.doubler, kind: "cube_decision", ...cube_dec_entry });
    } else {
        // A no-double carries its cube data forward, to embed in the next checker entry.
        res.pending_cube = { player: dec.doubler, ...cube_dec_entry };
    }

    // Responder error (only on double turns with a response)
    if (doubled && dec.response != null) {
        const resp_counts = !trivial_take_pass(dt, dp);
        let resp_err_raw = 0;
        if (resp_counts) {
            const optimal_r = Math.min(dt, dp);
            const actual_r = dec.response === "take" ? dt : dp;
            resp_err_raw = Math.max(0, actual_r - optimal_r);
            // The responder is the other side from the doubler.
            if (dec.is_doubler_p1) {
                res.p2_err += resp_err_raw;
                res.p2_dec += 1;
                res.p2_cube_dec += 1;
            } else {
                res.p1_err += resp_err_raw;
                res.p1_dec += 1;
                res.p1_cube_dec += 1;
            }
        }

        const cube_resp_entry = {
            player: dec.responder,
            kind: "cube_response",
            cube_value: dec.cube_value * 2,
            equity_take: py_round(dt, 4),
            equity_pass: py_round(dp, 4),
            optimal_response: dt <= dp ? "take" : "pass",
            player_response: dec.response,
            // What the ply actually was where that is not the response it is
            // judged as (a beaver is judged as the take it answers).
            ...(dec.played ? { played_action: dec.played } : {}),
            lost_equity: py_round(resp_err_raw, 4),
            upgraded: cube_upgraded,
            counted: resp_counts,
            // The same evaluation as the double beside it, so the same level.
            eval_level: ctx.eval_label(full_result.eval_level),
            board: board_p1(dec.board, dec.is_doubler_p1),
        };
        if (cube_probs != null) cube_resp_entry.probs = probs_list(cube_probs);

        const mwc_take = mwc(dt);
        const mwc_pass = mwc(dp);
        if (mwc_take !== null) cube_resp_entry.mwc_take = mwc_take;
        if (mwc_pass !== null) cube_resp_entry.mwc_pass = mwc_pass;
        const optimal_r = Math.min(dt, dp);
        const actual_r = dec.response === "take" ? dt : dp;
        const opt_mwc_r = mwc(optimal_r);
        const act_mwc_r = mwc(actual_r);
        if (opt_mwc_r !== null && act_mwc_r !== null) {
            // Mirror lost_equity: force 0 for a trivial (uncounted) response.
            cube_resp_entry.lost_mwc = resp_counts ? py_round(act_mwc_r - opt_mwc_r, 4) : 0;
        }
        res.entries.push(cube_resp_entry);
    }
    return res;
}

/** `_eval_resign_decision`. Resignations are judged only where the preset asks
 *  (`resign_errors`, XG's "calculate resign errors"), and no preset does, deep
 *  included: they are decisions to reconstruct and count for progress, and
 *  they contribute nothing. Judging them is a cube or checker evaluation of the
 *  position conceded (`_resign_equity` against it); it is not ported until a
 *  preset that wants it is. */
function eval_resign_decision(dec, ctx) {
    const res = new_result();
    if (!ctx.resign_errors || dec.points <= 0) return res;
    throw new BgsageUnsupported("Judging resignations is not available in your browser.");
}

/** The notation `compute_move_notation` gives a play. */
const notate = (dec, board, die1, die2) => canonicalNotation(dec.board, board, die1, die2);

/** One row of a decision's `move_options`. */
function option_of(dec, m, die1, die2, ctx) {
    const eq = Number(m.equity);
    const opt = {
        move: notate(dec, m.board, die1, die2),
        equity: py_round(eq, 4),
        eval_level: ctx.eval_label(m.eval_level),
        probs: probs_list(m.probs),
    };
    const mwc = eq_to_mwc(eq, dec.away1, dec.away2, dec.cube_value, dec.is_crawford);
    if (mwc !== null) opt.mwc = mwc;
    return opt;
}

/** Lexicographic order of two boards, as Python orders tuples. */
function board_order(a, b) {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
}

/**
 * `checker_eval._rollout_seeded`: a rollout tier over the screen's list. It
 * rolls out the screen's best, its runner-up when that is within
 * ROLLOUT_RUNNER_UP_WINDOW at the same depth, and the played move, and keeps
 * the screen's numbers for everything else, under the rolled group. Each
 * board is rolled out by the call the service's own path makes, and a board
 * the bearoff database holds reports the database's probabilities.
 */
function rollout_seeded(ctx, dec, seed, die1, die2) {
    const best = seed[0];
    const picked = [best];
    if (seed.length > 1 && seed[1].eval_level === best.eval_level
        && Number(best.equity) - Number(seed[1].equity) <= ROLLOUT_RUNNER_UP_WINDOW) {
        picked.push(seed[1]);
    }
    const played = seed.find((m) => same_board(m.board, dec.board_played));
    if (played && !picked.some((m) => same_board(m.board, played.board))) picked.push(played);

    const reply = ctx.engine.rollout({ ...position_of(ctx, dec), dice: [die1, die2] },
        picked.map((m) => m.board), { level: ENGINE_ROLLOUT[ctx.top.rollout] });
    const rolled = reply.moves.map((r) => ({
        board: r.board,
        equity: Number(r.equity),
        cubeless_equity: Number(r.cubeless_equity),
        probs: r.bearoff ?? r.probs,
        eval_level: "Rollout",
    }));
    // bgsage's own total order: cubeful, then cubeless, then the board.
    rolled.sort((a, b) => (b.equity - a.equity) || (b.cubeless_equity - a.cubeless_equity)
        || board_order(a.board, b.board));
    const out = rolled.concat(seed.filter((m) => !picked.some((p) => same_board(p.board, m.board)))
        .map((m) => ({ ...m })));
    const top = out[0].equity;
    for (const m of out) m.equity_diff = Number(m.equity) - top;
    return out;
}

/** The second pass's move list: a rollout tier over the screen, or the full
 *  screened search at the second pass's depth (an n-ply tier ignores a seed
 *  it is given without a window). */
function play_at_top(ctx, dec, cheap_moves, die1, die2) {
    if (ctx.top.rollout && cheap_moves.length && cheap_moves[0].eval_level !== "Rollout") {
        return rollout_seeded(ctx, dec, cheap_moves, die1, die2);
    }
    return ctx.engine.checker({ ...position_of(ctx, dec), dice: [die1, die2] },
        { ply: ctx.top.ply, match: true, played: dec.board_played }).moves;
}

/** `post_move_analytics` of the played board at a tier. */
function post_move_at(ctx, dec, tier) {
    return ctx.engine.post_move(position_of(ctx, dec), dec.board_played,
        tier.rollout ? { level: ENGINE_ROLLOUT[tier.rollout] } : { ply: tier.ply });
}

/** `_eval_checker_decision`. */
function eval_checker_decision(dec, ctx) {
    require_playable(dec, ctx, ctx.game.game_number);
    const res = new_result();
    const [die1, die2] = dec.dice;
    const played_notation = dec.notation || notate(dec, dec.board_played, die1, die2);
    let analyzed = false;
    let illegal_move = false;
    let checker_err = null;
    let played_eq = null;
    let best_eq = null;
    let forced_eq = null;
    let alternatives = [];
    // Only a second pass upgrades a decision.
    let checker_upgraded = false;
    const screen = ctx.screen ?? ctx.top;

    // A ply with no legal move is a forced one: the engine's single "legal play"
    // is the unchanged board, so it evaluates like any forced move, lands as one
    // played option with an empty notation, and stays out of PR.
    const legal = ctx.legal_boards(dec.board, die1, die2);
    if (legal.length === 1) {
        try {
            // The screen's level: a forced move has nothing to escalate.
            const forced_moves = ctx.engine.checker(
                { ...position_of(ctx, dec), dice: [die1, die2] }, { ply: screen.ply }).moves;
            if (forced_moves.length) {
                const m = forced_moves[0];
                const eq = Number(m.equity);
                forced_eq = eq;
                const opt = {
                    move: notate(dec, m.board, die1, die2),
                    equity: py_round(eq, 4),
                    eval_level: ctx.eval_label(m.eval_level),
                    probs: probs_list(m.probs),
                    played: true,
                };
                const mwc = eq_to_mwc(eq, dec.away1, dec.away2, dec.cube_value, dec.is_crawford);
                if (mwc !== null) opt.mwc = mwc;
                alternatives = [opt];
            }
        } catch { /* `checker_play error (forced)`: no row */ }
    } else if (legal.length >= 2 && !dec.no_legal) {
        let cheap_moves = null;
        try {
            // `checker_eval.checker_play` with the played move forced into the
            // search at every stage, so it is scored as deep as the best.
            cheap_moves = ctx.engine.checker(
                { ...position_of(ctx, dec), dice: [die1, die2] },
                { ply: screen.ply, match: true, played: dec.board_played }).moves;
        } catch { /* `checker_play error`: no rows */ }

        if (cheap_moves && cheap_moves.length >= 2) {
            const best_eq_b = Number(cheap_moves[0].equity);
            const tenth_eq_b = Number(cheap_moves[Math.min(9, cheap_moves.length - 1)].equity);
            if (Math.abs(best_eq_b - tenth_eq_b) >= CHECKER_SPREAD_EPS) {
                // The second pass runs on an error the screen can size: the
                // played move losing more than the error margin by the
                // screen's own numbers (or, should the screen ever not return
                // it, simply not being the screen's best). An error at or
                // under the margin stays at the screen. No ported preset has
                // a middle tier, so a near-tie stays at the screen too.
                let moves = cheap_moves;
                if (ctx.screen) {
                    const screen_row = cheap_moves.find((m) => same_board(m.board, dec.board_played));
                    const screen_error = screen_row
                        ? Math.abs(Number(screen_row.equity_diff)) > ctx.error_threshold_checker
                        : !same_board(cheap_moves[0].board, dec.board_played);
                    if (screen_error) {
                        moves = play_at_top(ctx, dec, cheap_moves, die1, die2);
                        checker_upgraded = true;
                    }
                }
                best_eq = Number(moves[0].equity);
                let played_m_eval_level = null;
                moves.forEach((m, i) => {
                    const is_played = same_board(m.board, dec.board_played);
                    if (is_played) {
                        checker_err = Math.abs(Number(m.equity_diff));
                        played_eq = Number(m.equity);
                        played_m_eval_level = m.eval_level;
                    }
                    if (i < 10 || is_played) {
                        const opt = option_of(dec, m, die1, die2, ctx);
                        if (is_played) opt.played = true;
                        alternatives.push(opt);
                    }
                });
                // `post_move_analytics` of the played board (`engine.post_move`):
                // the evaluation of the position the play left rather than of
                // the play, so the weaker of the two paths, and used only where
                // the list cannot answer. First for a played move scored below
                // the best's depth, which forcing it makes all but impossible.
                // At the second pass's level whichever list answered, as the
                // service's `tier_analyzer` is.
                const post_move = () => post_move_at(ctx, dec, ctx.top);
                if (checker_err !== null && played_m_eval_level !== moves[0].eval_level) {
                    try {
                        const post = post_move();
                        played_eq = Number(post.equity);
                        checker_err = Math.max(0, best_eq - played_eq);
                        const opt = alternatives.find((o) => o.played);
                        if (opt) {
                            opt.equity = py_round(played_eq, 4);
                            opt.eval_level = ctx.eval_label(moves[0].eval_level);
                        }
                    } catch {
                        // As the Python: the list's own number stands.
                    }
                }
                if (checker_err === null) {
                    // Then for a played board that is not among the legal plays:
                    // an illegal or restated play, which about one recorded play
                    // in a hundred is. Scored, and marked, and counted out of PR.
                    illegal_move = true;
                    res.illegal_moves += 1;
                    try {
                        const post = post_move();
                        played_eq = Number(post.equity);
                        checker_err = Math.max(0, best_eq - played_eq);
                        analyzed = true;
                        const opt = {
                            move: played_notation,
                            equity: py_round(played_eq, 4),
                            eval_level: ctx.eval_label(moves[0].eval_level),
                            probs: probs_list(post.probs),
                            played: true,
                            illegal_move: true,
                        };
                        const mwc = eq_to_mwc(played_eq, dec.away1, dec.away2, dec.cube_value, dec.is_crawford);
                        if (mwc !== null) opt.mwc = mwc;
                        alternatives.push(opt);
                        // `count_illegal` is off in every preset: an illegal play
                        // is not scored against the player.
                    } catch {
                        // As the Python: an unscorable board leaves the play unjudged.
                    }
                } else {
                    analyzed = true;
                    if (dec.is_p1) {
                        res.p1_err += checker_err;
                        res.p1_dec += 1;
                    } else {
                        res.p2_err += checker_err;
                        res.p2_dec += 1;
                    }
                }
            } else {
                // An already-decided position (every option scores the same):
                // alternatives for the viewer, but the move is not counted in PR.
                cheap_moves.forEach((m, i) => {
                    const is_played = same_board(m.board, dec.board_played);
                    if (i < 10 || is_played) {
                        const opt = option_of(dec, m, die1, die2, ctx);
                        if (is_played) opt.played = true;
                        alternatives.push(opt);
                    }
                });
            }
        }
    }

    const log_entry = {
        player: dec.player,
        kind: "checker",
        dice: [die1, die2],
        cube_value: dec.cube_value,
        cube_owner: dec.cube_owner,
        player_move: notate(dec, dec.board_played, die1, die2),
        // The source's own notation, for export's illegal-play ladder.
        notation: dec.notation ?? null,
        // The steps the source recorded for this play, which the exporter
        // prefers to anything it can re-derive from the two boards.
        move_steps: dec.move_steps ?? null,
        move_options: alternatives,
        // Boards in P1/White perspective for OGXM export.
        board_before: board_p1(dec.board, dec.is_p1),
        board_after: board_p1(dec.board_played, dec.is_p1),
    };
    if (illegal_move) log_entry.illegal_move = true;
    if (analyzed) {
        log_entry.lost_equity = py_round(checker_err, 4);
        // An illegal play is shown, scored and left out of PR (`count_illegal`
        // is off in every preset).
        log_entry.counted = !illegal_move;
        log_entry.upgraded = checker_upgraded;
        const best_mwc = eq_to_mwc(best_eq, dec.away1, dec.away2, dec.cube_value, dec.is_crawford);
        const played_mwc = eq_to_mwc(played_eq, dec.away1, dec.away2, dec.cube_value, dec.is_crawford);
        if (best_mwc !== null && played_mwc !== null) log_entry.lost_mwc = py_round(best_mwc - played_mwc, 4);
    }

    // Luck is 1-ply whatever the preset (`luck_analyzer`), so it is preset-independent;
    // the best equity is only a guard against 1-ply's sign error on a won game.
    const hint = best_eq !== null ? best_eq : forced_eq;
    const opening = same_board(dec.board, STARTING_BOARD);
    const rolled = roll_luck(ctx.engine, position_of(ctx, dec), die1, die2, {
        baseline: opening ? opening_baseline(dec.away1, dec.away2, dec.cube_value, dec.is_crawford) : null,
        hint,
    });
    if (rolled !== null) {
        const { luck: luck_val, preroll: preroll_eq_val } = rolled;
        log_entry.luck = luck_val;
        // A summary-only aggregate: MWC is compute-on-read in the file.
        if (dec.away1 > 0 && dec.away2 > 0) {
            const postroll_eq_raw = preroll_eq_val + luck_val;
            const luck_mwc_val = py_round(
                eq2mwc(postroll_eq_raw, dec.away1, dec.away2, dec.cube_value, Boolean(dec.is_crawford))
                - eq2mwc(preroll_eq_val, dec.away1, dec.away2, dec.cube_value, Boolean(dec.is_crawford)),
                6);
            if (dec.is_p1) res.p1_luck_mwc += luck_mwc_val;
            else res.p2_luck_mwc += luck_mwc_val;
        }
        if (dec.is_p1) {
            res.p1_luck += luck_val;
            res.p1_luck_count += 1;
        } else {
            res.p2_luck += luck_val;
            res.p2_luck_count += 1;
        }
    }
    res.entries.push(log_entry);
    return res;
}

const SIDE_KEYS = ["err", "dec", "cube_dec", "luck", "luck_mwc", "luck_count"];

/** `_collate_game`: merge one game's per-decision results, in decision order.
 *  The single place that knows cross-decision order -- the sequential
 *  `move_number`, and the no-double cube carried onto the next checker entry. */
function collate_game(results, game, game_result, is_crawford) {
    const tally = { illegal_moves: 0, moves: [] };
    for (const side of ["p1", "p2"]) for (const k of SIDE_KEYS) tally[`${side}_${k}`] = 0;
    let move_num = 0;
    let pending = null;

    for (const r of results) {
        for (const side of ["p1", "p2"]) for (const k of SIDE_KEYS) tally[`${side}_${k}`] += r[`${side}_${k}`];
        tally.illegal_moves += r.illegal_moves;

        for (const entry of r.entries) {
            if (entry.kind === "checker" && pending !== null) {
                entry.cube = pending;
                pending = null;
            }
            move_num += 1;
            entry.move_number = move_num;
            tally.moves.push(entry);
        }
        if (r.pending_cube !== null) pending = r.pending_cube;
    }

    const pr = (err, n) => (n > 0 ? (err / n) * 500.0 : NaN);
    return {
        game_number: game.game_number,
        score1_start: game.score1_start,
        score2_start: game.score2_start,
        is_crawford,
        game_result,
        p1_err: tally.p1_err,
        p1_dec: tally.p1_dec,
        p1_cube_dec: tally.p1_cube_dec,
        p1_pr: pr(tally.p1_err, tally.p1_dec),
        p1_luck: tally.p1_luck,
        p1_luck_mwc: tally.p1_luck_mwc,
        p1_luck_count: tally.p1_luck_count,
        p2_err: tally.p2_err,
        p2_dec: tally.p2_dec,
        p2_cube_dec: tally.p2_cube_dec,
        p2_pr: pr(tally.p2_err, tally.p2_dec),
        p2_luck: tally.p2_luck,
        p2_luck_mwc: tally.p2_luck_mwc,
        p2_luck_count: tally.p2_luck_count,
        illegal_moves: tally.illegal_moves,
        moves: tally.moves,
    };
}

/** `_pr_for_json`. */
const pr_for_json = (pr) => (Number.isNaN(pr) ? null : py_round(pr, 3));

// ---------------------------------------------------------------------------
// The match (match.analyze_ogxm)
// ---------------------------------------------------------------------------

/**
 * `analyze_ogxm`, serial: the internal analyzed `data`
 * dict (`summary` + `games[].moves[]`) that `to_ogxm_json` consumes.
 *
 * `player1`/`player2` in the summary are the OGXM's white/black.
 *
 * @param {object} ogxm  a match document, as `read_gvab` gives it
 * @param {object} engine  an engine from `create_engine`
 * @param {object} preset  one of `PRESETS`
 * @param {object} [options]
 * @param {(done: number, total: number) => void} [options.on_progress]  as
 *   Python's: once with (0, total) as soon as the total is known, then once per
 *   decision
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<object>}
 */
/** One tier of a preset: `{ply}` for an n-ply level, `{rollout}` for a truncated one. */
function tier_of(level) {
    if (LEVEL_PLY[level]) return { ply: LEVEL_PLY[level] };
    if (ENGINE_ROLLOUT[level]) return { rollout: level };
    throw new Error(`${level} is not a level the browser engine runs`);
}

async function analyze_ogxm(ogxm, engine, preset, { on_progress, signal } = {}) {
    if (preset.mid_pass_checker || preset.mid_pass_cube || preset.first_pass_cube || preset.second_pass_cube) {
        throw new Error("middle tiers and cube levels of their own are not ported");
    }
    // `level` is the authoritative one: the second pass, or a single pass's only.
    const level = preset.second_pass ?? preset.first_pass;
    const top = tier_of(level);
    const screen = preset.second_pass ? tier_of(preset.first_pass) : null;
    const level_display = LEVEL_DISPLAY[level] ?? level;
    // `_EvalCtx.eval_label`: a rollout row says which rollout.
    const eval_label = (raw) => (raw === "Rollout" ? level_display : raw);

    const ml = Number(ogxm.match_length || 0);
    const p1 = ogxm.player_white || "White";
    const p2 = ogxm.player_black || "Black";
    const crawford_rule = Boolean(ogxm.crawford);
    const jacoby_rule = Boolean(ogxm.jacoby);
    const beaver_rule = Boolean(ogxm.beaver);
    const cube_limit = ogxm.cube_limit || 0;
    const timestamp = ogxm.timestamp || 0;

    // Every legal board of a roll, as `possible_moves` lists them: a 1-ply pass
    // is the cheapest way to have the engine enumerate them.
    const legal_boards = (board, d1, d2) => engine.checker({ board, dice: [d1, d2] }, { ply: 1 }).moves.map((m) => m.board);

    // Every game's decisions up front (cheap), so the total is known before the
    // first engine call.
    const recons = reconstruct_decisions_from_ogxm(ogxm, legal_boards);
    const game_metas = recons.map((recon, gi) => (
        { game_number: gi + 1, score1_start: recon.sw, score2_start: recon.sb }));
    const total_decisions = recons.reduce((n, recon) => n + recon.decisions.length, 0);
    on_progress?.(0, total_decisions);

    let done = 0;
    let yielded = Date.now();
    const game_results = [];
    for (let gi = 0; gi < recons.length; gi++) {
        const recon = recons[gi];
        // `evaluate_game`: the context is read-only and shared by the decisions.
        const ctx = {
            engine, top, screen, eval_label, legal_boards,
            error_threshold_checker: preset.error_threshold_checker,
            error_threshold_cube: preset.error_threshold_cube,
            game: game_metas[gi],
            resign_errors: preset.resign_errors,
            jacoby: jacoby_rule, beaver: beaver_rule,
        };
        const results = [];
        for (const dec of recon.decisions) {
            abort_if_cancelled(signal);
            // The engine blocks; let a page paint and a cancel arrive now and then.
            if (Date.now() - yielded > 50) {
                await new Promise((resolve) => setTimeout(resolve, 0));
                yielded = Date.now();
            }
            if (dec.kind === "cube") results.push(eval_cube_decision(dec, ctx));
            else if (dec.kind === "checker") results.push(eval_checker_decision(dec, ctx));
            else if (dec.kind === "resign") results.push(eval_resign_decision(dec, ctx));
            done += 1;
            on_progress?.(done, total_decisions);
        }
        game_results.push(collate_game(results, game_metas[gi], recon.game_result, recon.is_crawford));
    }

    const sum = (key) => game_results.reduce((n, r) => n + r[key], 0);
    const sum_p1_err = sum("p1_err");
    const sum_p1_dec = sum("p1_dec");
    const sum_p2_err = sum("p2_err");
    const sum_p2_dec = sum("p2_dec");
    const sum_p1_luck = sum("p1_luck");
    const sum_p2_luck = sum("p2_luck");
    const p1_pr = sum_p1_dec > 0 ? (sum_p1_err / sum_p1_dec) * 500.0 : NaN;
    const p2_pr = sum_p2_dec > 0 ? (sum_p2_err / sum_p2_dec) * 500.0 : NaN;

    return {
        summary: {
            engine: bgsage_model_id(engine.bgsage),
            model_name: BGSAGE_MODEL_NAME,
            engine_build: BGSAGE_ENGINE_BUILD,
            // Every decision of the match was looked at: v2's `complete`.
            complete: true,
            rollout_levels: ROLLOUT_LEVELS,
            player1: p1,
            player2: p2,
            match_length: ml > 0 ? ml : null,
            crawford_rule,
            jacoby_rule,
            beaver_rule,
            cube_limit,
            event: ogxm.event || null,
            site: ogxm.site || null,
            // Unix seconds carried straight from the OGXM.
            timestamp,
            // The versioned label: what makes two analyses comparable.
            preset: preset.label,
            first_pass_level: preset.first_pass,
            first_pass_cube_level: preset.first_pass_cube,
            mid_pass_level: preset.mid_pass_checker,
            mid_pass_cube_level: preset.mid_pass_cube,
            close_threshold_checker: preset.close_threshold_checker,
            close_threshold_cube: preset.close_threshold_cube,
            error_threshold_checker: preset.error_threshold_checker,
            error_threshold_cube: preset.error_threshold_cube,
            second_pass_level: preset.second_pass,
            second_pass_cube_level: preset.second_pass_cube,
            eval_level: level,
            // The level luck runs at: always 1-ply.
            luck_eval_level: "1ply",
            player1_pr: pr_for_json(p1_pr),
            player2_pr: pr_for_json(p2_pr),
            player1_total_decisions: sum_p1_dec,
            player2_total_decisions: sum_p2_dec,
            player1_cube_decisions: sum("p1_cube_dec"),
            player2_cube_decisions: sum("p2_cube_dec"),
            player1_total_error: py_round(sum_p1_err, 4),
            player2_total_error: py_round(sum_p2_err, 4),
            player1_total_luck: py_round(sum_p1_luck, 4),
            ...(ml > 0 ? { player1_total_luck_mwc: py_round(sum("p1_luck_mwc"), 6) } : {}),
            player1_luck_rolls: sum("p1_luck_count"),
            player2_total_luck: py_round(sum_p2_luck, 4),
            ...(ml > 0 ? { player2_total_luck_mwc: py_round(sum("p2_luck_mwc"), 6) } : {}),
            player2_luck_rolls: sum("p2_luck_count"),
            illegal_moves: sum("illegal_moves"),
        },
        games: game_results.map((r) => ({
            game_number: r.game_number,
            score_start: { player1: r.score1_start, player2: r.score2_start },
            is_crawford: r.is_crawford,
            result: r.game_result,
            player1_pr: pr_for_json(r.p1_pr),
            player1_decisions: r.p1_dec,
            player1_luck: py_round(r.p1_luck, 4),
            ...(ml > 0 ? { player1_luck_mwc: py_round(r.p1_luck_mwc, 6) } : {}),
            player1_luck_rolls: r.p1_luck_count,
            player2_pr: pr_for_json(r.p2_pr),
            player2_decisions: r.p2_dec,
            player2_luck: py_round(r.p2_luck, 4),
            ...(ml > 0 ? { player2_luck_mwc: py_round(r.p2_luck_mwc, 6) } : {}),
            player2_luck_rolls: r.p2_luck_count,
            moves: r.moves,
        })),
    };
}

/** A ported preset by name, or a refusal naming the ones there are. */
function preset_named(name) {
    const p = PRESETS[name];
    if (!p) throw new BgsageUnsupported(`The ${name} preset is not available in your browser.`);
    return p;
}

/**
 * The service's analysis of a match document at `preset` (a key of
 * `PRESETS`), as `analyze_ogxm(ogxm, preset=..., jobs=1, threads=1)` returns it.
 *
 * @param {object} ogxm  a match document, as `read_gvab` gives it
 * @param {object} engine  an engine from `create_engine`
 * @param {string} preset
 * @param {object} [options]  `on_progress(done, total)`, `signal`
 * @returns {Promise<object>}  `{summary, games}`
 * @throws {BgsageUnsupported}
 */
export async function analyze_ogxm_bgsage(ogxm, engine, preset, options = {}) {
    return analyze_ogxm(ogxm, engine, preset_named(preset), options);
}

// ---------------------------------------------------------------------------
// The file (match.analyze_file, then write_gvab)
// ---------------------------------------------------------------------------

/** Lazily pull in the codec: only a run in progress needs the reader and
 *  writer. */
async function codec() {
    const [{ readGvab }, { write_gvab }, { appendAnalysis }, { gzip }] = await Promise.all([
        import("@gammonview/gvformat/reader.js"),
        import("@gammonview/gvformat/binary.js"),
        import("@gammonview/gvformat/merge.js"),
        import("pako"),
    ]);
    return { readGvab, write_gvab, appendAnalysis, gzip };
}

/** `to_ogxm_json(data, keep_orientation=True)`. The analysis is appended onto
 *  the document it came from, so it keeps that document's White -- the first
 *  player -- where `toOgxmJson` seats the alphabetically first. Its rule is
 *  about names only, so the players are lent names that sort the right way for
 *  the conversion and given theirs back after. It also leaves out what v2 adds
 *  to `analysis_info`, which is stated here as the Python does. */
function to_ogxm_json_keeping_orientation(data) {
    const { player1, player2 } = data.summary;
    const lend = player1 === player2 ? (name) => name
        : (name) => (name === player1 ? "1" : name === player2 ? "2" : name);
    const lent = {
        summary: { ...data.summary, player1: lend(player1), player2: lend(player2) },
        games: data.games.map((g) => ({
            ...g,
            result: g.result ? { ...g.result, winner: lend(g.result.winner) } : g.result,
            moves: g.moves.map((e) => ({ ...e, player: lend(e.player) })),
        })),
    };
    const ogxm = toOgxmJson(lent);
    ogxm.player_white = player1;
    ogxm.player_black = player2;
    const info = ogxm.analysis_info;
    if (info) {
        if (data.summary.model_name) info.model_name = data.summary.model_name;
        if (data.summary.engine_build) info.engine_build = data.summary.engine_build;
        if (data.summary.complete) info.complete = true;
    }
    // `attach_rollout_levels` has nothing to do for deep: it stamps the settings
    // of a rollout onto the rows that were rolled out, and none were.
    return ogxm;
}

/**
 * The service's analysis of a `.gvab` at `preset`, as `analyze_match` returns it but
 * gzipped, which is how the client stores and exchanges it: the match with its
 * existing analysis blocks kept and this one appended.
 *
 * Same progress shape as `analyze_gvab` and `analyze_in_browser`, so it can be
 * a destination beside them.
 *
 * @param {Uint8Array} gvab  OGXM binary bytes
 * @param {object} engine  an engine from `create_engine`
 * @param {object} [options]
 * @param {string} [options.preset]  a key of `PRESETS`; Deep by default
 * @param {(progress: {status: string, decisions_done: number, decisions_total: number, elapsed: number}) => void} [options.on_progress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<Uint8Array>} gzipped `.gvab` bytes
 * @throws {BgsageUnsupported}
 */
export async function analyze_gvab_bgsage(gvab, engine, { preset = "deep", on_progress, signal } = {}) {
    const started = Date.now();
    const chosen = preset_named(preset);
    const { readGvab, write_gvab, appendAnalysis, gzip } = await codec();
    const base = readGvab(gvab);
    const report = (status, done, total) => on_progress?.({
        status, decisions_done: done, decisions_total: total, elapsed: (Date.now() - started) / 1000,
    });
    let total = 0;
    const data = await analyze_ogxm(base, engine, chosen, {
        signal,
        on_progress: (done, n) => {
            total = n;
            report("running", done, n);
        },
    });
    const merged = appendAnalysis(base, to_ogxm_json_keeping_orientation(data));
    report("done", total, total);
    return gzip(write_gvab(merged));
}
