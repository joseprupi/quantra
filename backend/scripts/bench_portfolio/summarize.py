"""Render the ``results_*.json`` files of the bench into one markdown table.

Usage (from ``backend/``)::

    uv run python scripts/bench_portfolio/summarize.py [pfbench_out]
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

from _common import BOOK_DIR

_MODE_ORDER = {
    "per-trade": 0,
    "grouped": 1,
    "grouped-fanout": 2,
    "bundled": 3,
    "bundled-fanout": 4,
}


def _row(s: dict[str, Any]) -> str:
    cpu = s.get("cpu_s", {})
    engine_cpu = sum(v for k, v in cpu.items() if "engine" in k)
    orch_name = s.get("orchestrator_container", "pfbench-orchestrator")
    pg_name = s.get("postgres_container", "pfbench-postgres")
    orch_cpu = cpu.get(orch_name, 0.0) + s.get("bench_process_cpu_s", 0.0)
    cache = s.get("curve_cache", {})
    check = s.get("check")
    same = "ref" if check is None else ("yes" if check["mismatch_count"] == 0 else "NO")
    return (
        f"| {s.get('label', '')} | {s['book']} | {s['mode']} "
        f"| {len(s['engine_targets'])} | {s['concurrency']} "
        f"| {s['batch_size']} | {s['wall_s']:.2f} | {s['trades_per_s']:.0f} "
        f"| {s['engine_requests']} | {s.get('trades_per_engine_request') or ''} "
        f"| {engine_cpu:.1f} | {orch_cpu:.1f} | {cpu.get(pg_name, 0.0):.1f} "
        f"| {int(cache.get('MISS_BOOTSTRAP', 0))}/{int(cache.get('L1_HIT', 0))} "
        f"| {s['failed']} | {same} |"
    )


def main() -> None:
    folder = Path(sys.argv[1]) if len(sys.argv) > 1 else BOOK_DIR
    summaries = [
        json.loads(p.read_text(encoding="utf-8"))["summary"]
        for p in sorted(folder.glob("results_*.json"))
    ]
    summaries.sort(
        key=lambda s: (
            str(s["book"]),
            len(s["engine_targets"]),
            _MODE_ORDER.get(s["mode"], 9),
            s["batch_size"],
            s["concurrency"],
        )
    )
    print(
        "| run | book | mode | engines | K | batch cap | wall s | trades/s | engine req "
        "| trades per req | engine CPU s | orchestrator CPU s | postgres CPU s "
        "| curve boots/L1 hits | failed | NPVs == ref |\n"
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"
    )
    for s in summaries:
        print(_row(s))


if __name__ == "__main__":
    main()
