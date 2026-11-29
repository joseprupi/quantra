"""Hermetic tests for ``scripts/build_eod_snapshot.py`` (loaded by path, fake API)."""

from __future__ import annotations

import importlib.util
import json
import sys
from datetime import date
from pathlib import Path
from typing import Any

import httpx

_PATH = Path(__file__).resolve().parents[3] / "scripts" / "build_eod_snapshot.py"
_spec = importlib.util.spec_from_file_location("build_eod_snapshot", _PATH)
assert _spec is not None
assert _spec.loader is not None
eod = importlib.util.module_from_spec(_spec)
sys.modules["build_eod_snapshot"] = eod
_spec.loader.exec_module(eod)

DAY = date(2026, 11, 20)


def _api(
    existing: list[dict[str, Any]], complete: bool
) -> tuple[httpx.MockTransport, list[dict[str, Any]]]:
    posted: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/v1/market-snapshots" and request.method == "GET":
            return httpx.Response(200, json={"items": existing})
        if path == "/v1/market-snapshots" and request.method == "POST":
            body = json.loads(request.content)
            posted.append(body)
            return httpx.Response(
                201, json={"id": "new", "item_count": 40, "quote_count": 47, **body}
            )
        if path == "/v1/books":
            books = [{"id": "b1", "name": "Desk", "eod": True}, {"id": "b2", "eod": False}]
            return httpx.Response(200, json={"items": books, "page": {"has_more": False}})
        if path.endswith("/coverage"):
            assert request.url.params["book_id"] == "b1"
            missing = [] if complete else [{"kind": "index", "name": "ESTR books"}]
            return httpx.Response(
                200,
                json={
                    "positions": 10,
                    "covered": 10 if complete else 4,
                    "complete": complete,
                    "missing_items": missing,
                },
            )
        return httpx.Response(404, json={})

    return httpx.MockTransport(handler), posted


async def test_builds_the_first_snapshot_of_the_day() -> None:
    transport, posted = _api([], complete=True)
    async with httpx.AsyncClient(transport=transport, base_url="http://x") as client:
        assert await eod.build(client, DAY, None) == 0
    assert posted == [
        {"name": "EOD 2026-11-20", "as_of": "2026-11-20", "scope": "all", "source": "auto_eod"}
    ]


async def test_keeps_a_snapshot_that_covers_the_eod_books() -> None:
    existing = [{"id": "s1", "name": "EOD 2026-11-20", "created_at": "2026-11-20T21:45:00Z"}]
    transport, posted = _api(existing, complete=True)
    async with httpx.AsyncClient(transport=transport, base_url="http://x") as client:
        assert await eod.build(client, DAY, None) == 0
    assert posted == []


async def test_rebuilds_when_the_eod_books_read_newer_objects() -> None:
    existing = [
        {"id": "s1", "name": "EOD 2026-11-20", "created_at": "2026-11-20T08:00:00Z"},
        {"id": "s2", "name": "EOD 2026-11-20 #2", "created_at": "2026-11-20T09:00:00Z"},
    ]
    transport, posted = _api(existing, complete=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://x") as client:
        assert await eod.build(client, DAY, None) == 0
    assert [p["name"] for p in posted] == ["EOD 2026-11-20 #3"]
