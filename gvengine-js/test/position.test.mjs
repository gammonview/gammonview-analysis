// The browser position analysis (`src/position.js`) against the service's,
// position by position.
//
// fixtures/positions.json is `gvanalysis.analyze_position` at 3ply on thirty
// real decisions (scripts/position_fixtures.py) -- what `POST /position`
// answers -- plus a few of them upgraded at 2T, as `POST /position/moves` and
// `POST /position` at truncated2 answer. Here the WASM engine answers the same
// ids through `position_in_bgsage` and `moves_in_bgsage`, and the replies must
// agree on everything a reader sees: the decision, who is on roll, the best
// play, each play's name and steps, and every number the engine searched to
// the service's depth. The one licensed difference is the trimmed search's:
// rows it read shallower say so in `eval_level`, and are held to nothing --
// and since both lists stop at fifty, a position with more plays than that
// (doubles) can end its list on different plays. So plays are matched by
// where they leave the checkers, not by their place in the list.
//
// Skips when dist/ has not been built.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { boardToOgid, parseOgid } from "@gammonview/gvformat/ogid.js";
import { _flipBoard } from "@gammonview/gvformat/export.js";
import { moves_in_bgsage, position_in_bgsage, BGSAGE_READER } from "../src/position.js";
import { fixture as load_fixture, load_engine, skip } from "./engine.mjs";

const fixture = load_fixture("positions.json");
// The reply rounds to four places on both sides, so a value that straddles a
// rounding boundary can differ by one unit in the last place.
const EPS = 1.5e-4;

let engine;
before(async () => { if (!skip) engine = await load_engine(); });
after(() => engine?.destroy());

/** Where a play leaves the checkers, from the mover's side. Steps are named
 *  on the absolute 0-23 points, so White's are turned round first. */
function landing_board(ogid, steps, mover_is_white) {
    const state = parseOgid(ogid);
    const out = state.moverIsWhite === mover_is_white ? state.board.slice() : _flipBoard(state.board);
    for (const { from, pips } of steps ?? []) {
        const f = mover_is_white ? 25 - from : from;
        const t = Math.max(0, f - pips); // 0 is borne off
        out[f] -= 1;
        if (t > 0) {
            if (out[t] === -1) { out[t] = 1; out[0] += 1; } else if (out[t] >= 0) out[t] += 1;
        }
    }
    return out;
}

const landing = (ogid, steps, mover_is_white) => landing_board(ogid, steps, mover_is_white).join();

/** The position a play leaves, as an OGID: what a tutor passes as `played`. */
const played_ogid = (ogid, steps, mover_is_white) =>
    boardToOgid(landing_board(ogid, steps, mover_is_white), { moverIsWhite: mover_is_white });

test("the fixtures and the built engine are the same bgsage", { skip }, () => {
    assert.equal(fixture.bgsage, engine.bgsage);
});

fixture.positions.forEach(({ ogid, expected }, i) => {
    const reply = () => position_in_bgsage(engine, ogid);

    test(`position ${i} poses the same decision, from the same side`, { skip }, () => {
        const got = reply();
        for (const k of ["kind", "eval_level", "mover_is_white", "cube_value", "cube_owner",
            "away1", "away2", "is_crawford", "jacoby", "beaver", "dice"]) {
            assert.deepEqual([k, got[k]], [k, expected[k]]);
        }
        assert.equal(got.reader, BGSAGE_READER);
    });

    if (expected.kind === "cube") {
        test(`position ${i} reads the cube as the service does`, { skip }, () => {
            const { cube } = reply();
            for (const k of ["correct_action", "correct_response", "eval_level", "is_beaver"]) {
                assert.deepEqual([k, cube[k]], [k, expected.cube[k]]);
            }
            for (const k of ["no_double_equity", "double_take_equity", "double_pass_equity"]) {
                assert.ok(Math.abs(cube[k] - expected.cube[k]) < EPS, k);
            }
            for (const k of ["win", "gammon_win", "bg_win", "gammon_loss", "bg_loss"]) {
                assert.ok(Math.abs(cube.eval[k] - expected.cube.eval[k]) < EPS, k);
            }
        });
        return;
    }

    const key = (a) => landing(ogid, a.move, expected.mover_is_white);
    const theirs = () => new Map(expected.alternatives.map((a) => [key(a), a]));

    test(`position ${i} names and splits every play as the service does`, { skip }, () => {
        const got = reply();
        const by_landing = theirs();
        assert.equal(got.alternatives.length, expected.alternatives.length);
        for (const a of got.alternatives) {
            const t = by_landing.get(key(a));
            if (!t) continue; // beyond the service's fifty
            assert.equal(a.notation, t.notation);
            assert.deepEqual(a.move, t.move);
        }
    });

    // The best by the service's own numbers -- a tie (two plays that both
    // bear off the last checkers, say) may be broken either way.
    test(`position ${i} ranks first a play the service ranks first`, { skip }, () => {
        const got = reply();
        const best = theirs().get(key(got.alternatives[0]));
        assert.ok(best);
        assert.ok(Math.abs(best.equity - expected.alternatives[0].equity) < EPS);
        assert.equal(got.alternatives[0].eval_level, "3ply");
        assert.equal(got.alternatives[1]?.eval_level ?? "3ply", "3ply");
    });

    test(`position ${i}: every play read at 3-ply carries the service's numbers`, { skip }, () => {
        const by_landing = theirs();
        for (const a of reply().alternatives.filter((x) => x.eval_level === "3ply")) {
            const t = by_landing.get(key(a));
            assert.ok(t);
            assert.ok(Math.abs(a.equity - t.equity) < EPS);
            for (const k of ["win", "gammon_win", "bg_win", "gammon_loss", "bg_loss"]) {
                assert.ok(Math.abs(a.eval[k] - t.eval[k]) < EPS, k);
            }
        }
    });
});

// The upgrades, against the service's own 2T replies. One thread, so a few
// seconds a rollout: the fixtures hold four plays and two cubes.
fixture.upgrades.moves.forEach(({ ogid, notations, expected }, i) => {
    test(`2T: plays of checker decision ${i}, as /position/moves`, { skip }, () => {
        const got = moves_in_bgsage(engine, ogid, notations, "truncated2");
        assert.equal(got.eval_level, "truncated2");
        assert.deepEqual(got.moves.map((m) => m.notation), expected.moves.map((m) => m.notation));
        got.moves.forEach((m, k) => {
            const t = expected.moves[k];
            assert.equal(m.eval_level, t.eval_level);
            for (const f of ["equity", "cubeless_equity", "se"]) assert.ok(Math.abs(m[f] - t[f]) < EPS, f);
            for (const f of ["win", "gammon_win", "bg_win", "gammon_loss", "bg_loss"]) {
                assert.ok(Math.abs(m.eval[f] - t.eval[f]) < EPS, f);
            }
        });
    });
});

fixture.upgrades.cubes.forEach(({ ogid, expected }, i) => {
    test(`2T: cube decision ${i}, as /position`, { skip }, () => {
        const got = position_in_bgsage(engine, ogid, { level: "truncated2" });
        assert.equal(got.eval_level, "truncated2");
        for (const k of ["correct_action", "correct_response", "eval_level"]) {
            assert.deepEqual([k, got.cube[k]], [k, expected.cube[k]]);
        }
        for (const k of ["no_double_equity", "double_take_equity", "double_pass_equity"]) {
            assert.ok(Math.abs(got.cube[k] - expected.cube[k]) < EPS, k);
        }
        // A rollout's standard errors come back as the service's do.
        for (const k of ["no_double_se", "double_take_se"]) {
            assert.ok(expected.cube[k] != null, `fixture has ${k}`);
            assert.ok(Math.abs(got.cube[k] - expected.cube[k]) < EPS, k);
        }
    });
});

fixture.upgrades.whole.forEach(({ ogid, expected }, i) => {
    test(`2T: whole checker decision ${i}, as /position`, { skip }, () => {
        const got = position_in_bgsage(engine, ogid, { level: "truncated2" });
        assert.equal(got.eval_level, "truncated2");
        assert.equal(got.trimmed, undefined);
        const key = (a) => landing(ogid, a.move, expected.mover_is_white);
        const theirs = new Map(expected.alternatives.map((a) => [key(a), a]));
        assert.equal(got.alternatives.length, expected.alternatives.length);
        for (const a of got.alternatives) {
            const t = theirs.get(key(a));
            assert.ok(t);
            assert.deepEqual([a.notation, a.eval_level], [t.notation, t.eval_level]);
            assert.ok(Math.abs(a.equity - t.equity) < EPS);
        }
        assert.equal(got.alternatives[0].notation, expected.alternatives[0].notation);
    });
});

test("2T: a play the position does not have is refused by name", { skip }, () => {
    const { ogid } = fixture.upgrades.moves[0];
    assert.throws(() => moves_in_bgsage(engine, ogid, ["24/1"], "truncated2"), /not a legal move/);
});

// A match row recorded 5-6 names this play `7/1 6/1*`; the id arrives
// normalised to 6-5, under which the same play is `7/1* 6/1`
// (gammonview-analysis#7).
test("2T: a play is found by the name either order of the dice gives it", { skip }, () => {
    const ogid = "01223ffhhjjjlll:4455666778888kn:N0N:65:W:R:0:0:1:0";
    const got = moves_in_bgsage(engine, ogid, ["7/1 6/1*", "7/1* 6/1"], "truncated2");
    assert.deepEqual(got.moves.map((m) => m.notation), ["7/1 6/1*", "7/1* 6/1"]);
    assert.equal(got.moves[0].equity, got.moves[1].equity);
});

// The tutor's grade: the play being graded, passed as `played`, comes back
// read at 3-ply -- the worst play included -- with the service's number.
const checkers = fixture.positions.filter((p) => p.expected.kind === "checker");
checkers.forEach(({ ogid, expected }, i) => {
    test(`graded: checker decision ${i} reads its worst play at 3-ply`, { skip }, () => {
        const worst = expected.alternatives.at(-1);
        const played_board = landing(ogid, worst.move, expected.mover_is_white);
        const played = played_ogid(ogid, worst.move, expected.mover_is_white);
        const got = position_in_bgsage(engine, ogid, { played });
        const row = got.alternatives.find((a) => landing(ogid, a.move, expected.mover_is_white) === played_board);
        if (!row) return; // beyond the fifty a reply keeps; the tutor grades it from the list's worst
        assert.equal(row.eval_level, "3ply");
        assert.ok(Math.abs(row.equity - worst.equity) < EPS);
    });
});

test("graded: a played position that is not one of the plays is ignored", { skip }, () => {
    const { ogid } = checkers[0];
    assert.equal(position_in_bgsage(engine, ogid, { played: ogid }).kind, "checker");
});
