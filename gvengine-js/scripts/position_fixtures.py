"""The service's answers for the browser position-analysis parity test.

    npm run fixtures:position      (from gvengine-js; runs in the repo's venv)

Thirty decisions from the sample matches -- twenty checker plays and ten cube
decisions, a third of them recast as money games -- each encoded as an OGID in
the form a page sends it (`normalised` below), and answered by
`gvanalysis.analyze_position` at 3ply: the function behind `POST /position`.
A few are also upgraded at 2T, as `POST /position/moves` and `POST /position`
at truncated2 answer. Writes test/fixtures/positions.json, which
test/position.test.mjs holds `src/position.js` to. Regenerate when
`bgsage.version` moves.
"""
import glob
import importlib.metadata
import json
import random
from pathlib import Path

from gvanalysis.loader import load_ogxm
from gvanalysis.ogxm_reconstructor import reconstruct_decisions_from_ogxm
from gvanalysis.position import analyze_position
from gvanalysis.positionmove import analyze_moves
from gvformat.ogid import board_to_ogid

checker, cube = [], []
for f in sorted(glob.glob("samples/*/*")):
    if f.endswith(".md"):
        continue
    try:
        games = reconstruct_decisions_from_ogxm(load_ogxm(f))
    except Exception:
        continue
    for g in games:
        for d in g["decisions"]:
            if d["kind"] == "checker" and not d.get("no_legal"):
                checker.append(d)
            elif d["kind"] == "cube":
                cube.append(d)
rng = random.Random(1115)
picked = rng.sample(checker, 20) + rng.sample(cube, 10)
out = {"bgsage": importlib.metadata.version("bgsage"), "positions": []}
for i, d in enumerate(picked):
    mover_is_white = rng.random() < 0.5
    money = i % 3 == 2 or d["cube_owner"] == "dead"
    length = 0 if money else max(d["away1"], d["away2"]) + rng.randint(0, 3)
    mine, theirs = (0, 0) if money else (length - d["away1"], length - d["away2"])
    # The id as a page sends it (gammonview's `normalizeForAnalysis`): the
    # state the decision is read in -- "R" for a checker play, "C" with no dice
    # for a cube decision -- and the high die first, since a roll is unordered
    # and the key pins one spelling. `board_to_ogid` writes the low die first,
    # so that one is turned round after.
    checker_play = d["kind"] == "checker"
    ogid = board_to_ogid(
        d["board"], mover_is_white=mover_is_white,
        cube_value=1 if money and d["cube_value"] > 1 and d["cube_owner"] == "centered" else d["cube_value"],
        cube_owner=d["cube_owner"] if d["cube_owner"] != "dead" else "centered",
        dice=tuple(d["dice"]) if checker_play else None,
        game_state="R" if checker_play else "C",
        score_white=mine if mover_is_white else theirs, score_black=theirs if mover_is_white else mine,
        match_length=length, crawford=bool(d["is_crawford"]) and not money)
    fields = ogid.split(":")
    fields[3] = "".join(sorted(fields[3], reverse=True))
    ogid = ":".join(fields)
    out["positions"].append({"ogid": ogid, "expected": analyze_position(ogid, level="3ply")})

root = Path(__file__).resolve().parents[1]

# The upgrades, as the service answers them: the top two plays of the first two
# checker decisions rolled out at 2T (`POST /position/moves`), and the first two
# cube decisions read at 2T (`POST /position` at truncated2). Few, because the
# test runs them on one thread at ~6 s a rollout.
checkers = [p for p in out["positions"] if p["expected"]["kind"] == "checker"][:2]
cubes = [p for p in out["positions"] if p["expected"]["kind"] == "cube"][:2]
out["upgrades"] = {
    "moves": [{"ogid": p["ogid"], "notations": [a["notation"] for a in p["expected"]["alternatives"][:2]],
               "expected": analyze_moves(p["ogid"], [a["notation"] for a in p["expected"]["alternatives"][:2]],
                                         level="truncated2")} for p in checkers],
    "cubes": [{"ogid": p["ogid"], "expected": analyze_position(p["ogid"], level="truncated2")} for p in cubes],
    # A whole checker decision at 2T: what a note's Analyze button asks for.
    "whole": [{"ogid": p["ogid"], "expected": analyze_position(p["ogid"], level="truncated2")} for p in checkers[:1]],
}
path = root / "test/fixtures/positions.json"
path.write_text(json.dumps(out) + "\n")
print(f"wrote {path}: {len(out['positions'])} positions, bgsage {out['bgsage']}")
