# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Nicholas Vlamis

"""Pin the position documents for the JavaScript mirror.

``gvformat-js/test/test-position.js`` builds each case of
``tests/position_cases.py`` with the JavaScript ``positionDocument`` and holds
it to what is pinned here: the document the Python builder makes, the SHA-256
of its bytes, and what ``document_position`` reads back from the file.

Rerun after a change to either builder, and commit the result with it:
    uv run python tests/gen_position_fixtures.py
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_REPO_ROOT))
sys.path.insert(0, str(_REPO_ROOT / "tests"))

import position_cases as C  # noqa: E402
from gvformat import read_gvab, write_gvab  # noqa: E402
from gvformat.position import document_position, position_document  # noqa: E402


def main() -> int:
    out = {}
    for name, args in C.all_cases().items():
        doc = position_document(**args)
        data = write_gvab(doc)
        out[name] = {"args": args, "doc": doc, "sha256": hashlib.sha256(data).hexdigest(),
                     "length": len(data), "position": document_position(read_gvab(data))}
    C.FIXTURES.mkdir(parents=True, exist_ok=True)
    (C.FIXTURES / "cases.json").write_text(json.dumps(out, sort_keys=True) + "\n")
    print(f"wrote {C.FIXTURES / 'cases.json'} ({len(out)} cases)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
