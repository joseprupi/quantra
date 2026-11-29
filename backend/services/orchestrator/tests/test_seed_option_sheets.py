"""Hermetic tests for ``scripts/seed_option_sheets.py`` (loaded by path).

Covered: the dated copy of the USD curve keeps the source's points without
the roll markers, and a dated copy made by an earlier version (swap helpers
without a float index, refused by pricing) is restated with the current
points while keeping its date.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any

_SEED_PATH = Path(__file__).resolve().parents[3] / "scripts" / "seed_option_sheets.py"
_REF_PATH = Path(__file__).resolve().parents[3] / "scripts" / "seed_reference_entities.py"


def _load(name: str, path: Path) -> Any:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module  # dataclasses resolve their module by name
    spec.loader.exec_module(module)
    return module


sheets = _load("seed_option_sheets", _SEED_PATH)
ref = _load("seed_reference_entities_for_sheets", _REF_PATH)

_UST = "USD.RATES.UST.OFFICIAL."
_LEGACY_POINTS: list[dict[str, Any]] = [
    {
        "point_type": "SwapHelper",
        "point": {"tenor_number": n, "tenor_time_unit": "Years", "quote_id": f"{_UST}{n}Y.YIELD"},
    }
    for n in (1, 2, 5, 7, 10, 20, 30)
]


class _Resp:
    def __init__(self, status_code: int, payload: dict[str, Any]) -> None:
        self.status_code = status_code
        self._payload = payload
        self.text = ""

    def json(self) -> dict[str, Any]:
        return self._payload

    def raise_for_status(self) -> None:
        return None


class _Client:
    def __init__(self, curves: list[dict[str, Any]]) -> None:
        self.curves = {c["id"]: c for c in curves}
        self.patched: list[tuple[str, dict[str, Any]]] = []

    async def get(self, path: str, params: dict[str, Any] | None = None) -> _Resp:
        if path == "/v1/curves":
            items = list(self.curves.values())
            return _Resp(200, {"items": items, "page": {"has_more": False}})
        return _Resp(200, self.curves[path.rsplit("/", 1)[-1]])

    async def patch(self, path: str, json: dict[str, Any], headers: dict[str, str]) -> _Resp:
        self.patched.append((path, json))
        return _Resp(200, {})


def _usd() -> dict[str, Any]:
    curve = ref._usd_treasury_demo_curve()
    return {**curve, "id": "usd", "reference_date": "2026-11-13"}


def test_lacks_index_reference() -> None:
    assert sheets.lacks_index_reference(_LEGACY_POINTS)
    assert not sheets.lacks_index_reference(ref._usd_treasury_demo_curve()["points"])
    assert not sheets.lacks_index_reference(ref._gbp_ois_demo_curve()["points"])


def test_dated_copy_has_no_roll_marker() -> None:
    body = sheets.dated_curve_body(_usd(), "2026-11-13")
    assert body["name"] == "USD Treasury 2026-11-13 (option sheets)"
    assert body["reference_date"] == "2026-11-13"
    assert body["points"] == ref._usd_treasury_demo_curve()["points"]
    assert "local_id" not in body["body"]


async def test_legacy_dated_copy_is_restated_keeping_its_date() -> None:
    legacy = {
        "id": "old",
        "name": "USD Treasury 2026-07-14 (option sheets)",
        "reference_date": "2026-07-14",
        "points": _LEGACY_POINTS,
        "body": {"interpolator": "LogLinear"},
    }
    current = {
        "id": "new",
        "name": "USD Treasury 2026-11-13 (option sheets)",
        "reference_date": "2026-11-13",
        "points": ref._usd_treasury_demo_curve()["points"],
        "body": {},
    }
    client = _Client([_usd(), legacy, current])
    report = sheets.Report()
    await sheets.upgrade_dated_curves(client, report, "usd")
    assert [path for path, _ in client.patched] == ["/v1/curves/old"]
    _, body = client.patched[0]
    restated = body["points"]
    assert not sheets.lacks_index_reference(restated)
    quote_ids = [p["point"]["quote_id"] for p in restated]
    # Only the quotes the old copy used: the 3Y series may not reach back to its date.
    assert quote_ids == [p["point"]["quote_id"] for p in _LEGACY_POINTS]
    assert all(p in ref._usd_treasury_demo_curve()["points"] for p in restated)
    assert "2026-07-14" in body["body"]["description"]
    assert report.warnings == []
