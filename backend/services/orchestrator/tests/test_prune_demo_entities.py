"""Hermetic tests for ``scripts/prune_demo_entities.py`` (loaded by path)."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any

_PATH = Path(__file__).resolve().parents[3] / "scripts" / "prune_demo_entities.py"
_spec = importlib.util.spec_from_file_location("prune_demo_entities", _PATH)
assert _spec is not None
assert _spec.loader is not None
prune = importlib.util.module_from_spec(_spec)
sys.modules["prune_demo_entities"] = prune  # dataclasses resolve their module
_spec.loader.exec_module(prune)


class _Resp:
    def __init__(self, status_code: int, payload: Any) -> None:
        self.status_code = status_code
        self._payload = payload
        self.text = str(payload)

    def json(self) -> Any:
        return self._payload

    def raise_for_status(self) -> None:
        return None


class _Client:
    """Lists swaps (a marked example, a failing graph row + its wrapper, a pricing one)."""

    def __init__(self) -> None:
        self.priced: list[tuple[str, dict[str, Any]]] = []
        self.deleted: list[tuple[str, dict[str, str]]] = []

    async def get(self, path: str, params: dict[str, Any] | None = None) -> _Resp:
        if path == "/v1/swaps/ir":
            return _Resp(
                200,
                {
                    "items": [
                        {
                            "id": "ex",
                            "name": "Example",
                            "request": {"seed_example": {"anchor": "x"}},
                        },
                        {
                            "id": "bad",
                            "name": "Old",
                            "request": {"pricing": {"as_of_date": "2026-02-09"}},
                        },
                        {"id": "ok", "name": "Fine", "request": {}},
                        {
                            "id": "wrap",
                            "name": "Old",
                            "request": {"__wrapper__": True, "appId": "bad", "request": {}},
                        },
                    ],
                    "page": {"has_more": False},
                },
            )
        return _Resp(200, {"items": [], "page": {"has_more": False}})

    async def post(self, path: str, json: dict[str, Any] | None = None) -> _Resp:
        body = dict(json or {})
        self.priced.append((path, body))
        if body.get("swap_id") == "bad":
            return _Resp(
                422,
                {"error": "curve later", "code": "pricing_as_of_before_curve_date"},
            )
        return _Resp(200, {"result": {"npv": 12.5}})

    async def delete(self, path: str, headers: dict[str, str] | None = None) -> _Resp:
        self.deleted.append((path, dict(headers or {})))
        return _Resp(204, None)


def test_own_as_of_prefers_the_trade_then_none() -> None:
    assert prune._own_as_of({"pricing": {"as_of_date": "2026-02-09T00:00"}}) == "2026-02-09"
    assert prune._own_as_of({"as_of": "2025-01-15"}) == "2025-01-15"
    assert prune._own_as_of({}) is None


async def test_candidates_skip_examples_and_carry_their_wrapper() -> None:
    client = _Client()
    findings = await prune.check_products(client, "2026-11-11", examples=False)

    priced_ids = [body["swap_id"] for _p, body in client.priced]
    assert "ex" not in priced_ids  # marked example: never a candidate
    assert "wrap" not in priced_ids  # portal row: not priced itself
    by_id = {f.id: f for f in findings}
    assert by_id["bad"].ok is False
    assert by_id["bad"].as_of == "2026-02-09"  # its own as-of
    assert by_id["bad"].code == "pricing_as_of_before_curve_date"
    assert by_id["bad"].wrappers == [{"id": "wrap", "name": "Old"}]
    assert by_id["ok"].ok is True
    assert by_id["ok"].as_of == "2026-11-11"  # the portal default


async def test_apply_soft_deletes_the_wrapper_with_a_reason() -> None:
    client = _Client()
    findings = await prune.check_products(client, "2026-11-11", examples=False)
    done = await prune.apply(client, [f for f in findings if not f.ok])
    assert done == ["swaps_ir/wrap"]
    path, headers = client.deleted[0]
    assert path == "/v1/swaps/ir/wrap"
    assert headers["X-Change-Reason"] == prune.CHANGE_REASON


def test_default_is_dry_run() -> None:
    args = prune._parse([])
    assert args.apply is False
    assert args.examples is False
