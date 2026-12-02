"""The service's answers for the browser match-analysis parity test.

    npm run fixtures:match      (from gvengine-js; runs in the repo's venv)

Two sample matches -- a money game and a 5-point match -- each converted to
OGXM (`gvformat.mat.mat_to_ogxm`), written as the `.gvab` the browser is given
and read straight back with `read_gvab`, so that both sides start from the same
document. That document is analysed with the "deep" preset (one pass, 3-ply,
serial, one thread) the way the service does it: `analyze_ogxm` for the `data`
dict, and `analyze_match` for the analyzed `.gvab` the service would return;
and by `analyze_ogxm` at each of OTHER_PRESETS, serial and on one thread too.
Writes test/fixtures/match.json, which test/match.test.mjs holds `src/match.js`
to. Regenerate when `bgsage.version` moves.
"""
import base64
import importlib.metadata
import json
import tempfile
import time
from pathlib import Path

from gvanalysis import analyze_match
from gvanalysis.match import analyze_ogxm
from gvformat import read_gvab, write_gvab
from gvformat.mat import mat_to_ogxm

SAMPLES = {
    "money": "B4_SrGcsKAQmoTyHlgJCbM",
    "match5": "baR-U643iUDpvzTC",
    # Two of its recorded plays are not legal for their dice: the illegal-play
    # path (`post_move_analytics`), which the other two never reach.
    "illegal": "hQ8sVn2LbTdF4wRm",
}

# Beside deep: the presets with no middle tier, which the browser also runs.
OTHER_PRESETS = ("very_quick", "fast", "deep_plus")

root = Path(__file__).resolve().parents[1]
out = {"bgsage": importlib.metadata.version("bgsage"), "matches": {}}
for label, name in SAMPLES.items():
    gvab = write_gvab(mat_to_ogxm(Path(f"samples/mat/{name}.mat").read_text()))
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / f"{name}.gvab"
        path.write_bytes(gvab)
        t = time.perf_counter()
        data = analyze_ogxm(read_gvab(gvab), preset="deep", jobs=1, threads=1,
                            quiet=True, show_progress=False)
        print(label, "analyze_ogxm:", round(time.perf_counter() - t, 1), "s")
        t = time.perf_counter()
        analyzed = analyze_match(str(path), preset="deep", jobs=1, threads=1)
        print(label, "analyze_match:", round(time.perf_counter() - t, 1), "s")
    # The other presets the browser runs, as `data` only: the file is the
    # same function of it whichever preset made it, which `deep` already holds.
    presets = {}
    for preset in OTHER_PRESETS:
        t = time.perf_counter()
        presets[preset] = analyze_ogxm(read_gvab(gvab), preset=preset, jobs=1, threads=1,
                                       quiet=True, show_progress=False)
        print(label, preset, round(time.perf_counter() - t, 1), "s")
    out["matches"][label] = {
        "name": name,
        "input": base64.b64encode(gvab).decode(),
        "data": data,
        "analyzed": base64.b64encode(analyzed).decode(),
        "presets": presets,
    }
dest = root / "test/fixtures/match.json"
dest.write_text(json.dumps(out))
print("wrote", dest, dest.stat().st_size, "bytes")
