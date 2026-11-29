"""Option-quote sheets: the converter mapping + the ``/v1/option-quotes`` routes.

All data here is SYNTHETIC: the engine's own generated NDX-like sheet
(``fixtures/equity_vol/synthetic_ndx_like_forwards_request.json``, from the
engine repo's ``examples/data/implied_forwards``) exploded back into
vendor end-of-day file rows. No licensed quote is used or stored by these tests.
"""

from __future__ import annotations

import csv
import io
import json
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from quantra_common.auth.context import ApiKeyRecord
from quantra_common.settings import Environment, LogLevel
from quantra_orchestrator.api import option_quotes as oq_api
from quantra_orchestrator.app import create_app
from quantra_orchestrator.md.option_quotes import (
    SheetBuildError,
    build_sheet,
    build_sheet_from_csv,
)
from quantra_orchestrator.settings import OrchestratorSettings

FIXTURE = (
    Path(__file__).parent / "fixtures" / "equity_vol" / "synthetic_ndx_like_forwards_request.json"
)
API_KEY = "key-oq"
SPOT = 24000.0


def _synthetic_sheet() -> dict[str, Any]:
    doc = json.loads(FIXTURE.read_text())
    sheet: dict[str, Any] = doc["sheet"]
    return sheet


def _eod_rows(sheet: dict[str, Any], *, root: str = "NDX") -> list[dict[str, Any]]:
    """Explode a sheet into one end-of-day row per (expiry, strike, side)."""

    rows: list[dict[str, Any]] = []
    for line in sheet["quotes"]:
        for side, flag in (("call", "C"), ("put", "P")):
            rows.append(
                {
                    "underlying_symbol": "^NDX",
                    "quote_date": date(2026, 9, 30),
                    "root": root,
                    "expiration": date.fromisoformat(line["expiry"]),
                    "strike": Decimal(str(line["strike"])),
                    "option_type": flag,
                    "trade_volume": line.get(f"{side}_volume"),
                    "open_interest": line.get(f"{side}_open_interest"),
                    "bid_eod": Decimal(str(line[f"{side}_bid"])),
                    "ask_eod": Decimal(str(line[f"{side}_ask"])),
                    "bid_1545": None,
                    "ask_1545": None,
                    "underlying_bid_eod": Decimal("23999"),
                    "underlying_ask_eod": Decimal("24001"),
                    "underlying_bid_1545": None,
                    "underlying_ask_1545": None,
                }
            )
    return rows


_HEADER = list(oq_api._SHEET_COLUMNS)


def test_rows_rebuild_the_engine_sheet() -> None:
    sheet = _synthetic_sheet()
    built = build_sheet(_eod_rows(sheet), _HEADER, underlying_id="NDX_SYN")
    assert built.as_of_date == "2026-09-30"
    assert built.spot == {
        "id": "NDX_SYN_SPOT",
        "kind": "Price",
        "value": SPOT,
        "quote_type": "Curve",
    }
    assert built.source["spot_from"] == "file_bid_ask_mid"
    assert built.sheet["underlying_id"] == "NDX_SYN"
    assert built.sheet["option_style"] == "European"
    assert built.sheet["quotes"] == sheet["quotes"]


def test_snapshot_1545_reads_its_own_columns() -> None:
    rows = _eod_rows(_synthetic_sheet())
    with pytest.raises(SheetBuildError, match="snapshot"):
        build_sheet(
            rows,
            ["expiration", "strike", "option_type", "bid_eod", "ask_eod"],
            snapshot="1545",
            quote_date="2026-09-30",
            underlying_id="X",
        )
    for r in rows:
        r["bid_1545"], r["ask_1545"] = r["bid_eod"], r["ask_eod"]
        r["underlying_bid_1545"], r["underlying_ask_1545"] = Decimal("23998"), Decimal("24000")
    built = build_sheet(rows, _HEADER, snapshot="1545")
    assert built.spot["value"] == 23999.0
    assert built.source["spot_from"] == "file_bid_ask_mid_1545"
    assert built.sheet["id"] == "^NDX_2026-09-30_1545"


def test_several_roots_must_be_narrowed() -> None:
    sheet = _synthetic_sheet()
    rows = _eod_rows(sheet) + _eod_rows(sheet, root="NDXP")
    with pytest.raises(SheetBuildError, match="several roots"):
        build_sheet(rows, _HEADER)
    built = build_sheet(rows, _HEADER, root="NDXP")
    assert built.source["root_used"] == "NDXP"
    assert built.source["roots_present"] == ["NDX", "NDXP"]
    assert len(built.sheet["quotes"]) == len(sheet["quotes"])


def test_min_days_to_expiry_drops_short_expiries() -> None:
    sheet = _synthetic_sheet()
    built = build_sheet(_eod_rows(sheet), _HEADER, min_days_to_expiry=30)
    assert built.source["expiries_dropped_min_days"] == ["2026-10-16"]
    assert "2026-10-16" not in built.source["expiries"]


def test_csv_in_converter_format() -> None:
    sheet = _synthetic_sheet()
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=_HEADER)
    writer.writeheader()
    for row in _eod_rows(sheet):
        writer.writerow({k: ("" if v is None else v) for k, v in row.items()})
    built = build_sheet_from_csv(buf.getvalue(), underlying_id="NDX_SYN")
    assert built.sheet["quotes"] == sheet["quotes"]
    with pytest.raises(SheetBuildError, match="strike"):
        build_sheet_from_csv("expiration,option_type\n2026-10-16,C\n")


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


def _client() -> TestClient:
    async def _lookup(key: str) -> ApiKeyRecord | None:
        if key != API_KEY:
            return None
        return ApiKeyRecord(
            api_key_id="ak-oq",
            owner_uid="user-oq",
            name="OQ",
            email="oq@example.com",
            tier="free",
            active=True,
        )

    app = create_app(
        OrchestratorSettings(env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="t"),
        api_key_lookup=_lookup,
    )
    return TestClient(app, raise_server_exceptions=False)


H = {"X-API-Key": API_KEY}


def test_table_routes_without_the_licensed_dsn() -> None:
    """The sheet route answers 503; the probe answers 200 ``available: false``."""

    with _client() as client:
        resp = client.get(
            "/v1/option-quotes/sheet?underlying=^NDX&quote_date=2026-09-30", headers=H
        )
        assert resp.status_code == 503
        assert resp.json()["code"] == "option_quotes_unavailable"
        resp = client.get("/v1/option-quotes/underlyings", headers=H)
        assert resp.status_code == 200
        body = resp.json()
        assert body["available"] is False
        assert body["items"] == []
        assert resp.headers["cache-control"] == "no-store"


def test_sheet_route_builds_from_table_rows(monkeypatch: pytest.MonkeyPatch) -> None:
    sheet = _synthetic_sheet()
    seen: dict[str, Any] = {}

    async def fake_rows(
        _engine: object, **kwargs: Any
    ) -> tuple[list[dict[str, Any]], list[str], list[str]]:
        seen.update(kwargs)
        return _eod_rows(sheet), ["acme_eod_feed"], ["acme_eod_internal_use"]

    monkeypatch.setattr(oq_api, "read_sheet_rows", fake_rows)
    with _client() as client:
        client.app.state.option_quotes_engine = object()  # type: ignore[attr-defined]
        resp = client.get(
            "/v1/option-quotes/sheet",
            params={"underlying": "^NDX", "quote_date": "2026-09-30", "root": "NDX"},
            headers=H,
        )
    assert resp.status_code == 200, resp.text
    assert resp.headers["cache-control"] == "no-store"
    body = resp.json()
    assert seen == {"underlying": "^NDX", "quote_date": date(2026, 9, 30), "root": "NDX"}
    assert body["licensed"] is True
    # The stored vendor values never reach the response: generic labels only.
    assert body["source"]["license"] == "internal use"
    assert body["source"]["source"] == "licensed option-quote table"
    assert "acme" not in resp.text.lower()
    assert "internal_use" not in resp.text.lower()
    assert body["sheet"]["underlying_id"] == "NDX"
    assert body["spot"]["id"] == "NDX_SPOT"
    assert body["sheet"]["quotes"] == sheet["quotes"]


def test_sheet_route_404_on_no_rows(monkeypatch: pytest.MonkeyPatch) -> None:
    async def no_rows(_engine: object, **_kw: Any) -> tuple[list[Any], list[str], list[str]]:
        return [], [], []

    monkeypatch.setattr(oq_api, "read_sheet_rows", no_rows)
    with _client() as client:
        client.app.state.option_quotes_engine = object()  # type: ignore[attr-defined]
        resp = client.get(
            "/v1/option-quotes/sheet",
            params={"underlying": "^NDX", "quote_date": "2026-09-29"},
            headers=H,
        )
    assert resp.status_code == 404
    assert resp.json()["code"] == "option_quotes_not_found"


def test_underlyings_route(monkeypatch: pytest.MonkeyPatch) -> None:
    async def availability(_engine: object) -> list[dict[str, Any]]:
        common = {
            "underlying_symbol": "^NDX",
            "quote_date": date(2026, 9, 30),
            "first_expiry": date(2026, 10, 16),
            "last_expiry": date(2027, 12, 17),
            "source": "acme_eod_feed",
            "license": "acme_eod_internal_use",
        }
        return [
            {**common, "root": "NDX", "rows": 400, "expiries": 8},
            {**common, "root": "NDXP", "rows": 100, "expiries": 2},
        ]

    monkeypatch.setattr(oq_api, "read_availability", availability)
    with _client() as client:
        client.app.state.option_quotes_engine = object()  # type: ignore[attr-defined]
        resp = client.get("/v1/option-quotes/underlyings", headers=H)
    assert resp.status_code == 200
    body = resp.json()
    assert body["licensed"] is True
    [item] = body["items"]
    assert item["underlying_id"] == "NDX"
    [day] = item["quote_dates"]
    assert [r["root"] for r in day["roots"]] == ["NDX", "NDXP"]
    assert {(r["source"], r["license"]) for r in day["roots"]} == {
        ("licensed option-quote table", "internal use")
    }
    assert "acme" not in resp.text.lower()


def test_parse_pasted_engine_json_and_csv() -> None:
    doc = json.loads(FIXTURE.read_text())
    with _client() as client:
        resp = client.post(
            "/v1/option-quotes/sheet/parse",
            json={"sheet": doc["sheet"], "quote_date": "2026-09-30", "spot": SPOT},
            headers=H,
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["licensed"] is False
        assert body["source"]["source"] == "pasted"
        assert body["spot"]["value"] == SPOT
        assert body["sheet"] == doc["sheet"]

        bad = client.post(
            "/v1/option-quotes/sheet/parse",
            json={
                "sheet": {"id": "x", "underlying_id": "y", "quotes": [{"strike": 1.0}]},
                "quote_date": "2026-09-30",
                "spot": 1.0,
            },
            headers=H,
        )
        assert bad.status_code == 422
        assert bad.json()["code"] == "option_quotes_invalid"

        nospot = client.post(
            "/v1/option-quotes/sheet/parse",
            json={"sheet": doc["sheet"], "quote_date": "2026-09-30"},
            headers=H,
        )
        assert nospot.status_code == 422

        buf = io.StringIO()
        writer = csv.DictWriter(buf, fieldnames=_HEADER)
        writer.writeheader()
        for row in _eod_rows(doc["sheet"]):
            writer.writerow({k: ("" if v is None else v) for k, v in row.items()})
        resp = client.post("/v1/option-quotes/sheet/parse", json={"csv": buf.getvalue()}, headers=H)
        assert resp.status_code == 200, resp.text
        assert resp.json()["sheet"]["quotes"] == doc["sheet"]["quotes"]
