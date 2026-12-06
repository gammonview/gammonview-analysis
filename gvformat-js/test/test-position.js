// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Nicholas Vlamis

// One position as a document (`src/position.js`), held to the Python builder
// (`gvformat/position.py`). Each case of tests/position_cases.py, pinned in
// fixtures/position/cases.json by tests/gen_position_fixtures.py, must build
// the document Python built, write the bytes Python wrote, and read back to
// the position Python read.

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { write_gvab } from '../src/binary.js';
import { readGvab } from '../src/reader.js';
import {
  decisionOf, decisionPlyAt, documentPosition, isPositionDocument, positionDocument,
} from '../src/position.js';

const here = dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(readFileSync(join(here, 'fixtures', 'position', 'cases.json'), 'utf8'));

let passed = 0;
let failed = 0;
function assert(cond, label) {
  if (cond) { passed++; console.log(`OK  ${label}`); } else { failed++; console.log(`FAIL ${label}`); }
}
const plain = (x) => JSON.parse(JSON.stringify(x));

for (const [name, c] of Object.entries(cases)) {
  const doc = positionDocument(c.args);
  assert(isDeepStrictEqual(plain(doc), c.doc), `${name}: the document is Python's`);
  const bytes = write_gvab(doc);
  const sha = createHash('sha256').update(bytes).digest('hex');
  assert(sha === c.sha256 && bytes.length === c.length,
    `${name}: bytes equal the Python writer's (length ${bytes.length}, sha256 ${sha.slice(0, 12)})`);
  const back = readGvab(bytes);
  assert(isPositionDocument(back) && decisionOf(back) !== null, `${name}: reads back as a position`);
  assert(isDeepStrictEqual(plain(documentPosition(back)), c.position), `${name}: poses the position Python read`);
}

{
  const back = readGvab(write_gvab(positionDocument(cases['checker-with-reads'].args)));
  const a = decisionOf(back).analysis;
  assert(a.alternatives[0].dice_map?.roller === 'opponent' && a.alternatives[1].dice_map === undefined,
    'the replies travel on the play they answer');
  const cube = readGvab(write_gvab(positionDocument(cases['cube-with-reads'].args)));
  const [xg, ours] = decisionOf(cube).analyses;
  assert(xg.score_grid === undefined && ours.score_grid.length === 36 && ours.dice_map.market.pass === 40,
    'each block keeps its own reads');
}
{
  const match = { games: [{ plies: [{ action_id: 3, color: 1 }] }] };
  assert(!isPositionDocument(match) && decisionPlyAt(match) === null, 'a match is not a position');
  const board = positionDocument({ ...cases['cube-match'].args });
  board.games.at(-1).plies.pop();
  assert(isPositionDocument(board) && decisionPlyAt(board) === null, 'a board alone poses nothing');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
