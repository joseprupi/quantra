#!/usr/bin/env python3
"""Write the bundled SYNTHETIC seed sheets (no market data, licence-free).

The generator itself lives in the orchestrator package
(``quantra_orchestrator/sheets/generator.py``; the service runs it for
``POST /v1/option-sheets/generate``). This script loads that module by file
path and writes ``<name>.json`` + ``<name>.truth.json`` for the bundled specs
into ``quantra_orchestrator/data/option_sheets`` (the seed sources of
the platform).

Run with a python that has QuantLib 1.41 (the uv env has it via the dev
group, or any python3 with QuantLib installed)::

    uv run python tools/make_synthetic_sheet.py --out-dir /tmp/sheets
    uv run python tools/make_synthetic_sheet.py --out-dir /tmp/sheets --only synthetic_index_c
    uv run python tools/make_synthetic_sheet.py --out-dir /tmp/sheets --check
"""

from __future__ import annotations

import argparse
import importlib.util
import sys
from pathlib import Path
from types import ModuleType

HERE = Path(__file__).resolve().parent
PKG = HERE.parent / "services/orchestrator/src/quantra_orchestrator"
GENERATOR = PKG / "sheets" / "generator.py"


def _load_generator() -> ModuleType:
    spec = importlib.util.spec_from_file_location("_quantra_sheet_generator", GENERATOR)
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod  # dataclasses resolve annotations through sys.modules
    spec.loader.exec_module(mod)
    return mod


def main() -> None:
    gen = _load_generator()
    ap = argparse.ArgumentParser(description=(__doc__ or "").split("\n", 1)[0])
    ap.add_argument("--check", action="store_true", help="fail if a file differs")
    ap.add_argument("--only", action="append", help="sheet name (repeatable)")
    ap.add_argument("--out-dir", type=Path, required=True)
    args = ap.parse_args()
    stats = gen.observation_parameters()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    stale = []
    for spec in gen.SHEETS:
        if args.only and spec.name not in args.only:
            continue
        sheet, truth = gen.build(spec, stats)
        for path, text in (
            (args.out_dir / f"{spec.name}.json", gen.dump(sheet, ("sheet", "quotes"))),
            (args.out_dir / f"{spec.name}.truth.json", gen.dump(truth, ("lines",))),
        ):
            if args.check:
                if not path.exists() or path.read_text() != text:
                    stale.append(path.name)
                continue
            path.write_text(text)
        quotes = sheet["sheet"]["quotes"]
        sides = sum(1 for q in quotes for s in ("call", "put") if f"{s}_ask" in q)
        done = " (checked)" if args.check else ""
        print(f"{spec.name}: {len(quotes)} lines, {sides} quoted sides{done}")
    if stale:
        sys.exit(f"stale: {', '.join(stale)}; rerun tools/make_synthetic_sheet.py")


if __name__ == "__main__":
    main()
