// The browser match analysis (`src/match.js`) against the service's, field by
// field.
//
// fixtures/match.json is `gvanalysis.match.analyze_ogxm` (preset "deep", one
// job, one thread) and `analyze_match` on three sample matches -- a money game,
// a 5-point match, and one with illegal plays in it -- plus `analyze_ogxm` at
// Quick, Fast and Deep+ (scripts/match_fixtures.py). Here the WASM engine
// analyses the same input through `analyze_ogxm_bgsage` and
// `analyze_gvab_bgsage`, and the results must be the same document: every key,
// every string, boolean and count, every list in its order, and every number
// to within a unit in the fourth place (both sides round to four).
//
// What is not compared, and why: `analysis_id` and `timestamp` belong to the
// writer and the run, and `engine_build` says what ran the engine, which is
// deliberately not the service's.
//
// Skips when dist/ has not been built.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { read_gvab } from "@gammonview/gvformat";
import { analyze_gvab_bgsage, analyze_ogxm_bgsage, bgsage_model_id, BGSAGE_ENGINE_BUILD } from "../src/match.js";
import { fixture as load_fixture, load_engine, skip } from "./engine.mjs";

const fixture = load_fixture("match.json");
const EPS = Number(process.env.GV_EPS) || 1.5e-4;

let engine;
before(async () => { if (!skip) engine = await load_engine(); });
after(() => engine?.destroy());

const bytes = (b64) => new Uint8Array(Buffer.from(b64, "base64"));

/** How near a rollout preset's numbers must be: as `differences` takes it.
 *
 *  A 2T rollout plays out hundreds of games, and a cube decision inside one of
 *  them can sit so near its threshold that WASM's floating point and native
 *  bgsage's decide it differently. Measured: one rolled-out play of 123 in the
 *  three sample matches, its probabilities the same to every digit kept and
 *  its cubeful equity 0.0008 apart, the two plays rolled out beside it exact.
 *  So a rollout preset is held to 1e-3 a number and 0.05 a PR -- and to
 *  every string, flag, count, level and ordering exactly, as the others are. */
const ROLLOUT_TOLERANCE = { eps: 1e-3, pr: 0.05 };

/** Every difference between two documents, as "path: got vs want". */
function differences(got, want, at = "", skip_at = () => false, out = [], tolerance = null) {
    if (skip_at(at)) return out;
    if (typeof want === "number" && typeof got === "number") {
        // A PR is rounded to three places, so noise can tip one a whole unit.
        const eps = /_pr$/.test(at) ? (tolerance?.pr ?? 1.1e-3) : (tolerance?.eps ?? EPS);
        if (!(Math.abs(got - want) < eps)) out.push(`${at}: ${got} vs ${want}`);
    } else if (Array.isArray(want)) {
        if (!Array.isArray(got) || got.length !== want.length) {
            out.push(`${at}: length ${got?.length} vs ${want.length}`);
        } else {
            want.forEach((w, i) => differences(got[i], w, `${at}[${i}]`, skip_at, out, tolerance));
        }
    } else if (want && typeof want === "object") {
        if (!got || typeof got !== "object") {
            out.push(`${at}: ${JSON.stringify(got)} vs object`);
        } else {
            const keys = new Set([...Object.keys(want), ...Object.keys(got)]);
            for (const k of keys) {
                if (!(k in want) || !(k in got)) {
                    if (!skip_at(`${at}.${k}`)) out.push(`${at}.${k}: ${k in got ? "extra" : "missing"}`);
                } else {
                    differences(got[k], want[k], `${at}.${k}`, skip_at, out, tolerance);
                }
            }
        }
    } else if (got !== want) {
        out.push(`${at}: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`);
    }
    return out;
}

test("the fixtures and the built engine are the same bgsage", { skip }, () => {
    assert.equal(fixture.bgsage, engine.bgsage);
});

// Deep+ rolls out every error, so it is minutes a match on one thread --
// longer than the rest of the suite together. Opt in to run it:
//   GV_SLOW=1 npm test
const SLOW = Boolean(process.env.GV_SLOW);
const ROLLOUT_PRESETS = new Set(["deep_plus"]);

for (const [label, { input, data, analyzed, presets }] of Object.entries(fixture.matches)) {
    const cases = [["deep", data], ...Object.entries(presets)].filter(([p]) => SLOW || !ROLLOUT_PRESETS.has(p));
    for (const [preset, want] of cases) {
        test(`${label}: analyze_ogxm_bgsage at ${preset} is the service's data`, { skip }, async () => {
            const progress = [];
            const got = await analyze_ogxm_bgsage(read_gvab(bytes(input)), engine, preset, {
                on_progress: (done, total) => progress.push([done, total]),
            });
            // JSON, as the fixture is: undefined and NaN are not part of the data.
            assert.deepEqual(differences(JSON.parse(JSON.stringify(got)), want, "",
                (at) => at === ".summary.engine_build", [],
                ROLLOUT_PRESETS.has(preset) ? ROLLOUT_TOLERANCE : null).slice(0, 20), []);
            assert.equal(got.summary.engine_build, BGSAGE_ENGINE_BUILD);
            const total = progress[0][1];
            assert.deepEqual(progress[0], [0, total]);
            assert.deepEqual(progress.at(-1), [total, total]);
        });
    }

    test(`${label}: analyze_gvab_bgsage at deep is the service's analyzed file`, { skip }, async () => {
        const events = [];
        const gz = await analyze_gvab_bgsage(bytes(input), engine, { on_progress: (p) => events.push(p) });
        const got = read_gvab(new Uint8Array(zlib.gunzipSync(gz)));
        const want = read_gvab(bytes(analyzed));

        const info_skip = (at) => ["analysis_id", "timestamp", "engine_build"].some((k) => at === `.analysis_info.${k}`);
        assert.deepEqual(differences(got.analysis_info, want.analysis_info, ".analysis_info", info_skip), []);
        assert.equal(got.analysis_info.engine_build, BGSAGE_ENGINE_BUILD);
        assert.equal(got.analysis_info.model_id, bgsage_model_id(engine.bgsage));

        const { analysis_info: _a, ...got_rest } = got;
        const { analysis_info: _b, ...want_rest } = want;
        assert.deepEqual(differences(got_rest, want_rest).slice(0, 20), []);
        assert.equal(events.at(-1).status, "done");
    });
}

test("a preset the browser does not run is refused by name", { skip }, async () => {
    const { input } = Object.values(fixture.matches)[0];
    await assert.rejects(analyze_ogxm_bgsage(read_gvab(bytes(input)), engine, "world_class"), /world_class/);
});
