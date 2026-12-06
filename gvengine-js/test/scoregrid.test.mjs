// SPDX-License-Identifier: MIT
//
// The score grid (`src/scoregrid.js`): each cell is the cube read
// `position_in_bgsage` would give at that score, the position's own among them.
//
// Skips when dist/ has not been built.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { parseOgid } from "@gammonview/gvformat/ogid.js";
import { position_in_bgsage } from "../src/position.js";
import { GRID_AWAYS, cell_from_analysis, score_grid_available, score_grid_cell, score_grid_current, score_grid_position, score_grid_row } from "../src/scoregrid.js";
import { load_engine, skip } from "./engine.mjs";

// 9-point match, a double/pass; a money cube decision; a checker play.
const MATCH = "ccccchiijjjllnn:33444566688ddoo:N0N::B:C:5:3:9:0";
const MONEY = "0ehhhijjjmmnnoo:24466666888bbcd:N0N::B:C:0:0:0:0";
const CHECKER = "8cccehjjjllllnn:1112233:N0N:33:B:R:3:2:7:0";

const action = (cube) => (cube.correct_action === "double"
    ? (cube.correct_response === "take" ? "double_take" : "double_pass")
    : (cube.correct_response === "take" ? "no_double" : "too_good"));

let engine;
before(async () => { if (!skip) engine = await load_engine(); });
after(() => engine?.destroy());

test("a row is the doubler at one score against the taker at each", { skip }, () => {
    const row = score_grid_row(engine, MONEY, 5, { ply: 1 });
    assert.deepEqual(row.map((c) => c.away2), GRID_AWAYS);
    for (const c of row) {
        assert.equal(c.away1, 5);
        assert.ok(["no_double", "double_take", "double_pass", "too_good"].includes(c.action));
    }
});

test("the cell at the position's own score is the analysis's verdict", { skip }, () => {
    const state = parseOgid(MATCH);
    const current = score_grid_current(MATCH);
    assert.deepEqual(current, { away1: state.away1, away2: state.away2 });
    const cell = score_grid_row(engine, MATCH, current.away1).find((c) => c.away2 === current.away2);
    const read = position_in_bgsage(engine, MATCH);
    assert.equal(cell.action, action(read.cube));
    assert.ok(Math.abs(cell.nd - read.cube.no_double_equity) < 1.5e-4);
});

test("money has no cell of its own, and a checker play has no grid", { skip }, () => {
    assert.equal(score_grid_current(MONEY), null);
    assert.equal(score_grid_available(MONEY), true);
    assert.equal(score_grid_available(CHECKER), false);
    assert.equal(score_grid_row(engine, CHECKER, 3), null);
});

test("a cube already worth the doubler's match is dead", { skip }, () => {
    // The same board with the cube on 4, the doubler's (White, on roll).
    const owned = MONEY.replace(":N0N:", ":W2N:");
    assert.equal(parseOgid(owned).cubeOwner, "player");
    assert.equal(score_grid_available(owned), true);
    assert.ok(score_grid_row(engine, owned, 3, { ply: 1 }).every((c) => c.dead && c.action === null));
    assert.ok(!score_grid_row(engine, owned, 5, { ply: 1 }).some((c) => c.dead));
});

test("an upgraded cell is the analysis's own rollout at that score", { skip }, () => {
    const { away1, away2 } = score_grid_current(MATCH);
    const cell = score_grid_cell(engine, MATCH, away1, away2, { level: "truncated2" });
    const read = position_in_bgsage(engine, MATCH, { level: "truncated2" });
    assert.equal(cell.level, "truncated2");
    assert.equal(cell.action, action(read.cube));
    assert.ok(Math.abs(cell.nd - read.cube.no_double_equity) < 1.5e-4);
    assert.throws(() => score_grid_cell(engine, MATCH, away1, away2, { level: "rollout" }));
});

test("a cell asked as a whole position, as the helper is asked, is the cell", { skip }, () => {
    const offered = MATCH.replace(":N0N::B:C:", ":N0O::W:D:");
    assert.deepEqual(score_grid_current(offered), score_grid_current(MATCH));
    for (const id of [MATCH, offered]) {
        for (const [a1, a2] of [[3, 6], [7, 2]]) {
            const asked = score_grid_position(id, a1, a2);
            const cell = cell_from_analysis(a1, a2, position_in_bgsage(engine, asked), "3ply");
            const direct = score_grid_cell(engine, id, a1, a2);
            assert.equal(cell.action, direct.action);
            assert.ok(Math.abs(cell.nd - direct.nd) < 1.5e-4);
            assert.ok(Math.abs(cell.dt - direct.dt) < 1.5e-4);
        }
    }
    assert.equal(score_grid_position(CHECKER, 3, 3), null);
});
