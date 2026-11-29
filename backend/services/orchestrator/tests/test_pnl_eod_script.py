"""Hermetic tests for ``scripts/pnl_eod_reports.py`` (loaded by path, fake API)."""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

import httpx

_PATH = Path(__file__).resolve().parents[3] / "scripts" / "pnl_eod_reports.py"
_spec = importlib.util.spec_from_file_location("pnl_eod_reports", _PATH)
assert _spec is not None
assert _spec.loader is not None
pnl_eod = importlib.util.module_from_spec(_spec)
sys.modules["pnl_eod_reports"] = pnl_eod
_spec.loader.exec_module(pnl_eod)


def _api(existing_report: bool = False) -> tuple[httpx.MockTransport, list[dict[str, Any]]]:
    posted: list[dict[str, Any]] = []
    snaps = [
        {"id": "s1", "name": "EOD 2026-11-18", "as_of": "2026-11-18"},
        {"id": "s3", "name": "EOD 2026-11-20", "as_of": "2026-11-20"},
        {"id": "s2", "name": "EOD 2026-11-19", "as_of": "2026-11-19"},
    ]
    runs = {
        ("b1", "s2"): [{"id": "ra", "status": "done"}],
        ("b1", "s3"): [
            {"id": "rerun", "status": "done", "source_run_id": "x"},
            {"id": "rb", "status": "queued"},
        ],
        ("b2", "s3"): [{"id": "rc", "status": "done"}],
    }

    def handler(request: httpx.Request) -> httpx.Response:
        p = request.url.params
        if request.url.path == "/v1/market-snapshots":
            return httpx.Response(200, json={"items": snaps, "page": {"has_more": False}})
        if request.url.path == "/v1/books":
            books = [
                {"id": "b1", "name": "Desk", "eod": True},
                {"id": "b2", "name": "Other", "eod": True},
                {"id": "b3", "name": "Off", "eod": False},
            ]
            return httpx.Response(200, json={"items": books, "page": {"has_more": False}})
        if request.url.path == "/v1/runs":
            items = runs.get((p["book_id"], p["market_snapshot_id"]), [])
            return httpx.Response(200, json={"items": items})
        if request.url.path == "/v1/pnl-reports" and request.method == "GET":
            items = (
                [{"id": "old", "run_a_id": "ra", "run_b_id": "rb", "status": "done"}]
                if existing_report
                else []
            )
            return httpx.Response(200, json={"items": items})
        if request.url.path == "/v1/pnl-reports" and request.method == "POST":
            body = json.loads(request.content)
            posted.append(body)
            return httpx.Response(202, json={"id": "new", **body})
        return httpx.Response(404, json={})

    return httpx.MockTransport(handler), posted


async def test_queues_a_report_on_the_last_two_eod_runs() -> None:
    transport, posted = _api()
    async with httpx.AsyncClient(transport=transport, base_url="http://x") as client:
        rc = await pnl_eod.report(client, argparse.Namespace(as_of=None, wait=False))
    assert rc == 0
    # b1: A = run on 11-19, B = the full run on 11-20 (not the rerun); b2 has no run A.
    assert posted == [{"book_id": "b1", "run_a_id": "ra", "run_b_id": "rb"}]


async def test_idempotent_and_as_of() -> None:
    transport, posted = _api(existing_report=True)
    async with httpx.AsyncClient(transport=transport, base_url="http://x") as client:
        assert await pnl_eod.report(client, argparse.Namespace(as_of=None, wait=False)) == 0
        assert posted == []
        snaps = await pnl_eod._snapshots(client, pnl_eod.date(2026, 11, 19))
        assert [s["id"] for s in snaps] == ["s1", "s2"]
        assert await pnl_eod._snapshots(client, pnl_eod.date(2026, 11, 21)) == []
