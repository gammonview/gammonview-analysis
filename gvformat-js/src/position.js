// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Nicholas Vlamis

// One position as a document: what a `.gvap` file holds. Mirrors
// `gvformat/position.py` -- the two build the same document from the same
// position, byte for byte once written (test/test-position.js).
//
// A `.gvap` is a `.gvab` -- same codec, same bytes; the extension says it is
// one position rather than a match. The format records matches, so a position
// is a game whose plies put the board where it is and then pose the decision:
//
//     games 0..   finished games that carry the score (none at 0-0)
//     last game   ply 0   SET_POSITION, the board in the file's absolute frame
//                 ...     DOUBLE/TAKE pairs that raise the cube to its value
//                 last    the decision: a roll (action 0-20) or a double (21),
//                         each analysis block's reading of it on this ply
//
// The games and doubles ahead of the decision are invented (`history`): the
// format has no field for a score or a cube, only histories that produce
// them. A cube raised but owned by nobody, or a dead cube, cannot be produced,
// and goes out centred on 1. A copy stored beside the position's own id -- a
// saved position's -- needs none of it, and is the board alone.
//
// The decision's analysis may carry its score grid and dice maps
// (`decisionextras.js`), and they travel in the file with it.

import { ACTION_DOUBLE, ACTION_SET_POSITION, ACTION_TAKE, DICE_TABLE } from './constants.js';
import { flipBoard, parseOgid } from './ogid.js';

/** "This game was won", the match still running: what a converter writes for
 *  a game that ends without a resignation. */
const ACTION_WIN_GAME = 24;

// A game's `winner` is 0 for white; a ply's `color` is 1 for white.
const WINNER_WHITE = 0;
const WINNER_BLACK = 1;
const PLY_WHITE = 1;
const PLY_BLACK = 0;

/** A 26-entry white-as-mover board in the file's absolute frame. */
function p1ToAbsolute(board) {
  const out = new Array(26).fill(0);
  out[0] = board[25];
  out[25] = board[0] === 0 ? 0 : -board[0];
  for (let j = 1; j < 25; j++) out[j] = board[25 - j];
  return out;
}

/** The action id of a roll, low die first. */
export function diceActionId(d1, d2) {
  const lo = Math.min(d1, d2);
  const hi = Math.max(d1, d2);
  const id = DICE_TABLE.findIndex(([a, b]) => a === lo && b === hi);
  if (id < 0) throw new Error(`not a legal roll: (${d1}, ${d2})`);
  return id;
}

/** Finished games that put the score where the position's game starts.
 *
 *  Their order is what says whether that game is the Crawford game: v2 does
 *  not store it but derives it, as the first game at whose start one side is
 *  1-away. So a side 1-away in the Crawford game wins the last of them, and
 *  one 1-away after it wins the first, leaving the other's win as the
 *  Crawford game that went by. */
function scoreGames(scoreWhite, scoreBlack, matchLength, crawford) {
  const wins = [[WINNER_WHITE, scoreWhite], [WINNER_BLACK, scoreBlack]];
  const oneAway = wins.filter(([, points]) => matchLength && points === matchLength - 1).map(([w]) => w);
  if (oneAway.length === 1 && (oneAway[0] === WINNER_WHITE) === Boolean(crawford)) wins.reverse();
  const games = [];
  for (const [winner, points] of wins) {
    if (!points) continue;
    const color = winner === WINNER_WHITE ? PLY_WHITE : PLY_BLACK;
    games.push({
      game_index: games.length, winner, points_won: points,
      is_crawford: false, is_lastgame: false, first_to_move: color,
      plies: [{ color, action_id: ACTION_WIN_GAME }],
    });
  }
  return games;
}

function cubePlies(cubeValue, ownerColor) {
  if (!(cubeValue > 1) || ownerColor === null) return [];
  const exchanges = Math.round(Math.log2(cubeValue));
  let doubler = exchanges % 2 ? 1 - ownerColor : ownerColor;
  const plies = [];
  for (let i = 0; i < exchanges; i++) {
    plies.push({ color: doubler, action_id: ACTION_DOUBLE });
    plies.push({ color: 1 - doubler, action_id: ACTION_TAKE });
    doubler = 1 - doubler;
  }
  return plies;
}

/**
 * The document of one position, ready for `write_gvab`.
 *
 * The position is the decision's, from the side deciding: `board` in that
 * side's perspective (own checkers positive, index 25 their bar), `dice` for a
 * checker play or null for a cube decision, `cube_owner` ("centered",
 * "player", "opponent") relative to them, `away1` theirs. `blocks` are
 * `{info, analysis}` pairs, primary first, each analysis the decision's as a
 * match ply's would be; `moves` the play made from the position, when one was
 * (a position lifted from a match).
 *
 * @param {object} p
 * @param {number[]} p.board
 * @param {boolean} p.mover_is_white
 * @param {number[]|null} p.dice
 * @param {number} [p.cube_value=1]
 * @param {string} [p.cube_owner="centered"]
 * @param {number} [p.match_length=0]
 * @param {number} [p.away1=0]
 * @param {number} [p.away2=0]
 * @param {boolean} [p.crawford=false]
 * @param {boolean} [p.jacoby=true]  money rules the analyses were read under;
 * @param {boolean} [p.beaver=true]  off at a match score whatever is passed
 * @param {object[]} [p.blocks]
 * @param {object[]} [p.moves]
 * @param {boolean} [p.history=true]  invent the games and doubles that carry
 *   the score and the cube: a file needs them, a stored copy does not
 * @param {number} [p.timestamp]  unix seconds; now when omitted
 * @param {string} [p.player_white] @param {string} [p.player_black]
 * @param {string} [p.event] @param {string} [p.site]
 * @returns {object}
 */
export function positionDocument({
  board, mover_is_white: moverIsWhite, dice,
  cube_value: cubeValue = 1, cube_owner: cubeOwner = 'centered',
  match_length: matchLength = 0, away1 = 0, away2 = 0, crawford = false,
  jacoby = true, beaver = true, blocks = [], moves = null, history = true,
  timestamp = null, player_white: playerWhite = '', player_black: playerBlack = '',
  event = '', site = '',
}) {
  const p1 = moverIsWhite ? [...board] : flipBoard(board);
  const color = moverIsWhite ? PLY_WHITE : PLY_BLACK;
  let scoreWhite = 0;
  let scoreBlack = 0;
  if (matchLength) {
    const mine = matchLength - away1;
    const theirs = matchLength - away2;
    [scoreWhite, scoreBlack] = moverIsWhite ? [mine, theirs] : [theirs, mine];
  }
  const ownerColor = cubeOwner === 'player' ? color : cubeOwner === 'opponent' ? 1 - color : null;

  const plies = [{ color, action_id: ACTION_SET_POSITION, set_position: p1ToAbsolute(p1) }];
  if (history) plies.push(...cubePlies(cubeValue, ownerColor));
  let decision;
  if (dice && dice.length) {
    const [lo, hi] = [Math.min(...dice), Math.max(...dice)];
    decision = { color, action_id: diceActionId(lo, hi), d1: lo, d2: hi, moves: [...(moves || [])] };
  } else {
    decision = { color, action_id: ACTION_DOUBLE };
  }
  const infos = [];
  (blocks || []).forEach((block, k) => {
    infos.push(block.info || {});
    (decision.analyses ||= []).push({ ...block.analysis, analysis_index: k });
  });
  plies.push(decision);

  const games = history ? scoreGames(scoreWhite, scoreBlack, matchLength, crawford) : [];
  const doc = {
    match_length: matchLength,
    player_white: playerWhite, player_black: playerBlack,
    white_score: scoreWhite, black_score: scoreBlack,
    crawford: matchLength > 0,
    jacoby: !matchLength && jacoby !== false,
    beaver: !matchLength && beaver !== false,
    raccoon: false, result: 0, source: 0,
    timestamp: timestamp ?? Math.floor(Date.now() / 1000),
    event, site,
    games: [...games, {
      game_index: games.length, points_won: 0,
      is_crawford: Boolean(crawford), is_lastgame: false,
      first_to_move: color, plies,
    }],
  };
  if (infos.length) doc.analyses_info = infos;
  return doc;
}

// ---------------------------------------------------------------------------
// Reading one back
// ---------------------------------------------------------------------------

/** Whether `doc` is one position rather than a match: its last game opens on
 *  a SET_POSITION ply. A match starts from the opening position and never says
 *  so; everything ahead of that ply in a position file is invented. */
export function isPositionDocument(doc) {
  const games = doc?.games || [];
  return games[games.length - 1]?.plies?.[0]?.action_id === ACTION_SET_POSITION;
}

/** Where a position document's decision is, `[game, ply]`: its last ply, when
 *  that is a roll or a double. Null for a match, and for a position posing
 *  nothing (a board alone, or one whose last ply is an invented take). */
export function decisionPlyAt(doc) {
  if (!isPositionDocument(doc)) return null;
  const gi = doc.games.length - 1;
  const plies = doc.games[gi].plies;
  const pi = plies.length - 1;
  return (plies[pi]?.action_id ?? 99) <= ACTION_DOUBLE ? [gi, pi] : null;
}

/** The decision ply of a position document, or null. */
export function decisionOf(doc) {
  const at = decisionPlyAt(doc);
  return at ? doc.games[at[0]].plies[at[1]] : null;
}

/**
 * The position a document read back poses, in `positionDocument`'s terms:
 * `board`, `mover_is_white`, `dice`, `cube_value`, `cube_owner`,
 * `match_length`, `away1`, `away2`, `crawford`, `jacoby`, `beaver` and
 * `moves`. Null when it poses none.
 *
 * Read from the position the reader derived before the decision, which is a
 * turn's middle (`IB`) rather than the decision it was written from: the
 * decision is the ply's own action, a double (a cube decision, no dice) or a
 * roll (low die first; the order is not kept). The money rules are the
 * document's, false at a match score.
 */
export function documentPosition(doc) {
  const ply = decisionOf(doc);
  if (!ply || !ply.ogid_before) return null;
  const s = parseOgid(ply.ogid_before);
  const cube = ply.action_id === ACTION_DOUBLE;
  const money = !doc.match_length;
  return {
    board: [...s.board], mover_is_white: s.moverIsWhite,
    dice: cube ? null : DICE_TABLE[ply.action_id].slice(0, 2),
    cube_value: s.cubeValue, cube_owner: s.cubeOwner,
    match_length: s.matchLength, away1: s.away1, away2: s.away2,
    crawford: s.crawford,
    jacoby: money && Boolean(doc.jacoby), beaver: money && Boolean(doc.beaver),
    moves: cube ? [] : [...(ply.moves || [])],
  };
}

export {
  positionDocument as position_document, isPositionDocument as is_position_document,
  decisionPlyAt as decision_ply_at, decisionOf as decision_of, documentPosition as document_position,
  diceActionId as dice_action_id,
};
