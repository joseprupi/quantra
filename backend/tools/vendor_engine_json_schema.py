#!/usr/bin/env python3
"""Vendor the engine's FlatBuffers JSON schema as a Python module.

The engine ships one JSON schema per root table (``flatc --jsonschema`` output
in ``flatbuffers/json/*.schema.json``). Every file repeats the definitions it
reaches; this script merges them (a definition that differs between two files
is an error), strips the ``description`` texts and writes the result as a
plain dict literal to ``_generated/engine_json_schema.py``. A Python module
rather than a JSON file so the schema ships with the package in every build
(source and compiled images) without package-data plumbing.

``quantra_common.engine_client.fb_json`` reads it to convert between the
engine's JSON shape (snake_case keys, enum names, ``<field>_type`` union
discriminators) and the vendored FlatBuffers object API.

Run it next to ``regen_engine_bindings.sh``, from the same engine checkout:

    QUANTRA_ENGINE_REPO=/path/to/quantraserver \
        uv run python tools/vendor_engine_json_schema.py "engine 0.16.11 1fc0fea"
"""

from __future__ import annotations

import json
import os
import pprint
import sys
from pathlib import Path
from typing import Any

_TARGET = (
    Path(__file__).resolve().parent.parent
    / "packages/common/src/quantra_common/engine_client/_generated/engine_json_schema.py"
)


def _strip(node: object) -> object:
    if isinstance(node, dict):
        return {k: _strip(v) for k, v in node.items() if k != "description"}
    if isinstance(node, list):
        return [_strip(v) for v in node]
    return node


def main(argv: list[str]) -> int:
    repo = os.environ.get("QUANTRA_ENGINE_REPO")
    if not repo:
        print("QUANTRA_ENGINE_REPO is required", file=sys.stderr)
        return 2
    source = argv[1] if len(argv) > 1 else "unknown"
    schema_dir = Path(repo) / "flatbuffers" / "json"
    files = sorted(schema_dir.glob("*.schema.json"))
    if not files:
        print(f"no *.schema.json under {schema_dir}", file=sys.stderr)
        return 2
    merged: dict[str, Any] = {}
    for path in files:
        defs = json.loads(path.read_text())["definitions"]
        for name, raw in defs.items():
            body = _strip(raw)
            if name in merged and merged[name] != body:
                print(f"definition {name} differs in {path.name}", file=sys.stderr)
                return 1
            merged[name] = body
    text = (
        '"""Engine FlatBuffers JSON schema (generated; do not edit).\n\n'
        f"Source: {source}, {len(files)} schema files, {len(merged)} definitions.\n"
        'Regenerate with ``tools/vendor_engine_json_schema.py``.\n"""\n\n'
        "from typing import Any\n\n"
        f"SOURCE = {source!r}\n\n"
        "DEFINITIONS: dict[str, Any] = "
        + pprint.pformat(dict(sorted(merged.items())), width=100, sort_dicts=False)
        + "\n"
    )
    _TARGET.write_text(text)
    print(f"wrote {_TARGET} ({len(merged)} definitions)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
