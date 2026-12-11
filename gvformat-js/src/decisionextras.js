// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Nicholas Vlamis

// A decision's score grid and dice maps: engine reads that cost seconds to
// minutes (an SR++ grid is minutes of a computer), kept on the decision they
// are about so a file opens with them rather than reading them again.
//
// In the document they are fields of a decision's analysis object:
//
//   analysis.score_grid        a cube decision read at other match scores:
//                              cells as `@gammonview/engine`'s
//                              `score_grid_row` gives them
//   analysis.dice_map          the mover's 21 rolls (a cube decision), with
//                              its market count in `market`
//   analysis.dice_map_doubled  the same rolls after a double and a take
//   analysis.rollout_se        a rolled-out cube decision's standard errors,
//                              `{no_double, double_take, double_gap}`, the
//                              last the doubling question's own (an alternative's
//                              `rollout_se` is v2's own field and is not this)
//   alternative.dice_map       the opponent's replies to that play
//
// On the wire (profile, "Values of ours on a decision") each is an `ANNO`
// record of ours at decision or alternative scope, keyed
// `x-gammonview-scoregrid`, `x-gammonview-dicemap`,
// `x-gammonview-dicemap.doubled` and `x-gammonview-rollout-se`, its value `1:` and compact JSON. They ride
// the document's own annotation machinery -- placement, an alternative's
// place in DECS, the fallback for what ANNO cannot address -- so this module
// only turns fields into records before a write (`lowerExtras`) and records
// back into fields after a read (`liftExtras`). Equities come back at four
// places.
//
// A record of ours this reader cannot read (a later body version) stays in
// `annotations`, where the writer passes it through; a document that holds
// both such a record and the field it would become is refused.

export const SCORE_GRID_KEY = 'x-gammonview-scoregrid';
export const DICE_MAP_KEY = 'x-gammonview-dicemap';
export const DICE_MAP_DOUBLED_KEY = 'x-gammonview-dicemap.doubled';
export const ROLLOUT_SE_KEY = 'x-gammonview-rollout-se';
const VERSION = '1:';

/** Field on a decision -> its key. An alternative holds only `dice_map`. */
const DECISION_FIELDS = [
  ['score_grid', SCORE_GRID_KEY],
  ['dice_map', DICE_MAP_KEY],
  ['dice_map_doubled', DICE_MAP_DOUBLED_KEY],
  ['rollout_se', ROLLOUT_SE_KEY],
];
const ALTERNATIVE_FIELDS = [['dice_map', DICE_MAP_KEY]];

/** The levels a grid cell is read at. */
export const GRID_LEVELS = ['3ply', 'truncated2', 'truncated3'];
const ACTIONS = { no_double: 'ND', double_take: 'DT', double_pass: 'DP', too_good: 'TG' };
const ACTION_OF = Object.fromEntries(Object.entries(ACTIONS).map(([k, v]) => [v, k]));
const MARKS = { double_take: 'DT', double_pass: 'DP', too_good: 'TG' };
const MARK_OF = Object.fromEntries(Object.entries(MARKS).map(([k, v]) => [v, k]));

const r4 = (x) => Math.round(x * 1e4) / 1e4;
const num = (x) => typeof x === 'number' && Number.isFinite(x);
const count = (x) => Number.isInteger(x) && x >= 0;
/** A dice map is read at 1- to 4-ply, its market count a ply deeper than 1. */
const mapPly = (x) => [1, 2, 3, 4].includes(x);
const marketPly = (x) => [2, 3, 4].includes(x);
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

function body(value) {
  if (typeof value !== 'string' || !value.startsWith(VERSION)) return null;
  try { return JSON.parse(value.slice(VERSION.length)); } catch { return null; }
}

function fail(what) { throw new Error(`${what} is not one the codec can write`); }

// ---------------------------------------------------------------------------
// The score grid
// ---------------------------------------------------------------------------

/** A grid's cells as a record value: each `[away1, away2, action, nd, dt, dp,
 *  level]`, or `[away1, away2, null, level]` for a dead cube. */
export function encodeScoreGrid(cells) {
  if (!Array.isArray(cells) || !cells.length) fail('a score grid');
  const out = cells.map((c) => {
    if (!isObj(c) || !count(c.away1) || !count(c.away2) || !GRID_LEVELS.includes(c.level)) fail('a grid cell');
    if (c.dead) return [c.away1, c.away2, null, c.level];
    if (!(c.action in ACTIONS) || !num(c.nd) || !num(c.dt) || !num(c.dp)) fail('a grid cell');
    return [c.away1, c.away2, ACTIONS[c.action], r4(c.nd), r4(c.dt), r4(c.dp), c.level];
  }).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (let i = 1; i < out.length; i++) {
    if (out[i][0] === out[i - 1][0] && out[i][1] === out[i - 1][1]) fail('a grid with a score twice');
  }
  return VERSION + JSON.stringify({ cells: out });
}

/** The cells of a score grid value, or null if it is not one this reads. */
export function decodeScoreGrid(value) {
  const b = body(value);
  if (!isObj(b) || !Array.isArray(b.cells)) return null;
  const cells = [];
  for (const c of b.cells) {
    if (!Array.isArray(c) || !count(c[0]) || !count(c[1])) return null;
    if (c[2] === null && c.length === 4 && GRID_LEVELS.includes(c[3])) {
      cells.push({ away1: c[0], away2: c[1], dead: true, action: null, nd: null, dt: null, dp: null, level: c[3] });
    } else if (c.length === 7 && c[2] in ACTION_OF && num(c[3]) && num(c[4]) && num(c[5])
        && GRID_LEVELS.includes(c[6])) {
      cells.push({ away1: c[0], away2: c[1], dead: false, action: ACTION_OF[c[2]],
        nd: c[3], dt: c[4], dp: c[5], level: c[6] });
    } else {
      return null;
    }
  }
  return cells.length ? cells : null;
}

// ---------------------------------------------------------------------------
// The dice map
// ---------------------------------------------------------------------------

const ROLLS = [];
for (let a = 1; a <= 6; a++) for (let b = a; b <= 6; b++) ROLLS.push(`${a}${b}`);
const diceText = (d) => (Array.isArray(d) && d.length === 2 && d[0] >= 1 && d[0] <= d[1] && d[1] <= 6
  && Number.isInteger(d[0]) && Number.isInteger(d[1]) ? `${d[0]}${d[1]}` : null);
const diceOf = (s) => [Number(s[0]), Number(s[1])];
const weightOf = (s) => (s[0] === s[1] ? 1 : 2);

/** Whether `rows` names each of the 21 rolls once, by `textOf`. */
const all21 = (rows, textOf) => rows.length === 21
  && new Set(rows.map(textOf)).size === 21 && rows.every((r) => ROLLS.includes(textOf(r)));

/** A dice map as a record value: `{ply, roller, doubled, rules, won?,
 *  average, rolls: [["<d1><d2>", equity, mark?]...], market?}`. */
export function encodeDiceMap(map) {
  if (!isObj(map) || !mapPly(map.ply) || !['mover', 'opponent'].includes(map.roller)) fail('a dice map');
  const b = {
    ply: map.ply, roller: map.roller, doubled: Boolean(map.doubled),
    rules: (map.jacoby === false ? '' : 'j') + (map.beaver === false ? '' : 'b'),
  };
  if (map.won) {
    b.won = true;
  } else {
    const rolls = Array.isArray(map.rolls) ? map.rolls : [];
    if (!num(map.average) || !all21(rolls, (r) => diceText(r?.dice))) fail('a dice map');
    b.average = r4(map.average);
    b.rolls = rolls.map((r) => {
      if (!num(r.equity)) fail('a dice map');
      const row = [diceText(r.dice), r4(r.equity)];
      if ('cube' in r) {
        if (r.cube !== null && !(r.cube in MARKS)) fail('a dice map');
        row.push(r.cube === null ? null : MARKS[r.cube]);
      }
      return row;
    });
  }
  const m = map.market;
  if (m !== null && m !== undefined) {
    const rolls = isObj(m) && Array.isArray(m.rolls) ? m.rolls : [];
    if (!marketPly(m.ply) || !count(m.pass) || !count(m.too_good) || !count(m.gainers)
        || !(m.decision === null || m.decision === undefined || m.decision in ACTIONS)
        || !all21(rolls, (r) => diceText(r?.dice))
        || !rolls.every((r) => count(r.pass) && count(r.too_good) && count(r.gainers))) {
      fail('a market count');
    }
    b.market = [m.ply, m.decision ?? null, m.pass, m.too_good, m.gainers,
      rolls.map((r) => [diceText(r.dice), r.pass, r.too_good, r.gainers])];
  }
  return VERSION + JSON.stringify(b);
}

/** A dice map value as the field holds it, or null if it is not one this reads. */
export function decodeDiceMap(value) {
  const b = body(value);
  if (!isObj(b) || !mapPly(b.ply) || !['mover', 'opponent'].includes(b.roller)
      || typeof b.rules !== 'string') return null;
  const map = {
    ply: b.ply, roller: b.roller, doubled: Boolean(b.doubled),
    jacoby: b.rules.includes('j'), beaver: b.rules.includes('b'),
    won: Boolean(b.won), average: null, rolls: [], market: null,
  };
  if (!map.won) {
    if (!num(b.average) || !Array.isArray(b.rolls) || !all21(b.rolls, (r) => Array.isArray(r) && r[0])) return null;
    for (const row of b.rolls) {
      if (!num(row[1]) || row.length > 3) return null;
      const roll = { dice: diceOf(row[0]), weight: weightOf(row[0]), equity: row[1] };
      if (row.length === 3) {
        if (row[2] !== null && !(row[2] in MARK_OF)) return null;
        roll.cube = row[2] === null ? null : MARK_OF[row[2]];
      }
      map.rolls.push(roll);
    }
    map.average = b.average;
  }
  const m = b.market;
  if (m !== undefined) {
    if (!Array.isArray(m) || m.length !== 6 || !marketPly(m[0])
        || !(m[1] === null || m[1] in ACTIONS) || ![m[2], m[3], m[4]].every(count)
        || !Array.isArray(m[5]) || !all21(m[5], (r) => Array.isArray(r) && r[0])
        || !m[5].every((r) => r.length === 4 && [r[1], r[2], r[3]].every(count))) return null;
    map.market = {
      ply: m[0], decision: m[1], pass: m[2], too_good: m[3], gainers: m[4],
      rolls: m[5].map((r) => ({ dice: diceOf(r[0]), weight: weightOf(r[0]), pass: r[1], too_good: r[2], gainers: r[3] })),
    };
  }
  return map;
}

// ---------------------------------------------------------------------------
// A cube rollout's standard errors
// ---------------------------------------------------------------------------

const SE = [['no_double', 'nd'], ['double_take', 'dt'], ['double_gap', 'dg']];

/** A cube decision's standard errors as a record value: `{nd?, dt?, dg?}`, at least
 *  one, each a finite equity no less than zero. */
export function encodeRolloutSe(se) {
  if (!isObj(se)) fail("a cube's standard errors");
  const b = {};
  for (const [field, short] of SE) {
    const v = se[field];
    if (v === undefined || v === null) continue;
    if (!num(v) || v < 0) fail("a cube's standard errors");
    b[short] = r4(v);
  }
  if (!Object.keys(b).length) fail("a cube's standard errors");
  return VERSION + JSON.stringify(b);
}

/** A cube decision's standard errors as the field holds them, or null if the
 *  value is not one this reads. */
export function decodeRolloutSe(value) {
  const b = body(value);
  if (!isObj(b) || !Object.keys(b).length || Object.keys(b).some((k) => !['nd', 'dt', 'dg'].includes(k))) return null;
  if (!Object.values(b).every((v) => num(v) && v >= 0)) return null;
  const out = {};
  for (const [field, short] of SE) if (short in b) out[field] = b[short];
  return out;
}

const ENCODE = { score_grid: encodeScoreGrid, dice_map: encodeDiceMap, dice_map_doubled: encodeDiceMap, rollout_se: encodeRolloutSe };
const DECODE = { score_grid: decodeScoreGrid, dice_map: decodeDiceMap, dice_map_doubled: decodeDiceMap, rollout_se: decodeRolloutSe };

// ---------------------------------------------------------------------------
// Fields <-> records
// ---------------------------------------------------------------------------

/** Every object in an analysis that holds a decision's fields, with the
 *  fields it may hold: the analysis itself, a checker play's cube sub-decisions,
 *  and each alternative. */
function holders(a) {
  const out = [[a, DECISION_FIELDS]];
  for (const name of ['missed_double', 'cube_decision']) {
    if (isObj(a[name])) out.push([a[name], DECISION_FIELDS]);
  }
  for (const alt of Array.isArray(a.alternatives) ? a.alternatives : []) {
    if (isObj(alt)) out.push([alt, ALTERNATIVE_FIELDS]);
  }
  return out;
}

/** After a read: on each analysis object of `objs`, the records of ours this
 *  reads taken out of `annotations` and put in their fields. */
export function liftExtras(objs) {
  for (const a of objs) {
    if (!isObj(a)) continue;
    for (const [h, fields] of holders(a)) {
      if (!Array.isArray(h.annotations)) continue;
      const keep = [];
      for (const rec of h.annotations) {
        // Only a bare record is ours to lift: one with a language, an author or a
        // drawing on it was written by someone else and stays theirs.
        const bare = isObj(rec) && Object.keys(rec).every((k) => k === 'key' || k === 'value');
        const field = bare && fields.find(([, key]) => rec.key === key);
        const value = field && h[field[0]] === undefined ? DECODE[field[0]](rec.value) : null;
        if (value !== null) h[field[0]] = value;
        else keep.push(rec);
      }
      if (keep.length) h.annotations = keep;
      else delete h.annotations;
    }
  }
}

function hasFields(a) {
  return isObj(a) && holders(a).some(([h, fields]) => fields.some(([f]) => h[f] !== undefined && h[f] !== null));
}

function lowered(a) {
  const copy = (h, fields) => {
    const out = { ...h };
    const recs = [];
    for (const [f, key] of fields) {
      const v = h[f];
      delete out[f];
      if (v === undefined || v === null) continue;
      if ((h.annotations || []).some((r) => r?.key === key)) {
        throw new Error(`a decision holds both ${f} and an annotation keyed ${key}`);
      }
      recs.push({ key, value: ENCODE[f](v) });
    }
    if (recs.length) out.annotations = [...(Array.isArray(h.annotations) ? h.annotations : []), ...recs];
    return out;
  };
  const out = copy(a, DECISION_FIELDS);
  for (const name of ['missed_double', 'cube_decision']) {
    if (isObj(a[name])) out[name] = copy(a[name], DECISION_FIELDS);
  }
  if (Array.isArray(a.alternatives)) {
    out.alternatives = a.alternatives.map((alt) => (isObj(alt) ? copy(alt, ALTERNATIVE_FIELDS) : alt));
  }
  return out;
}

/** Before a write: `doc` with each decision's fields turned into records of
 *  ours on its annotations. The document itself when it holds none; a copy
 *  along the path to them otherwise, the input untouched. */
export function lowerExtras(doc) {
  const any = (doc.games || []).some((g) => (g.plies || []).some((p) => hasFields(p.analysis)
    || (Array.isArray(p.analyses) && p.analyses.some(hasFields))));
  if (!any) return doc;
  const memo = new Map();
  const low = (a) => {
    if (!hasFields(a)) return a;
    if (!memo.has(a)) memo.set(a, lowered(a));
    return memo.get(a);
  };
  return {
    ...doc,
    games: (doc.games || []).map((g) => ({
      ...g,
      plies: (g.plies || []).map((p) => {
        if (!hasFields(p.analysis) && !(Array.isArray(p.analyses) && p.analyses.some(hasFields))) return p;
        const out = { ...p };
        if (p.analysis !== undefined) out.analysis = low(p.analysis);
        if (Array.isArray(p.analyses)) out.analyses = p.analyses.map(low);
        return out;
      }),
    })),
  };
}
