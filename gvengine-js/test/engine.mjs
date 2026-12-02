// The real engine over `dist/`, for the analysis tests: single-threaded, as a
// page's worker runs it. `skip` is set when `dist/` has not been built.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { create_engine } from "../src/engine.js";

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");

export const skip = fs.existsSync(path.join(dist, "manifest.json")) ? false : "dist/ not built: run ./build.sh";

export async function load_engine() {
    const manifest = JSON.parse(fs.readFileSync(path.join(dist, "manifest.json")));
    const { default: factory } = await import(pathToFileURL(path.join(dist, "gvengine.mjs")).href);
    return create_engine({ factory, manifest, read: async (name) => fs.readFileSync(path.join(dist, name)) });
}

export function fixture(name) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return JSON.parse(fs.readFileSync(path.join(here, "fixtures", name)));
}
