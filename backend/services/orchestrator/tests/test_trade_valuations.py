"""Hermetic parts of ``GET /v1/{product}/{id}/valuations`` (the DB part: test_runs_db.py)."""

from __future__ import annotations

import pytest
from fastapi import HTTPException

from quantra_orchestrator.portfolio.api_valuations import (
    currency_of,
    error_of,
    measures_of,
    parse_valuation_sort,
    router,
)
from quantra_orchestrator.portfolio.kinds import PRODUCT_KINDS


def test_one_route_per_product() -> None:
    paths = {getattr(r, "path", "") for r in router.routes}
    assert paths == {f"{path}/{{trade_id}}/valuations" for _, path in PRODUCT_KINDS.values()}


def test_measures_leave_npv_and_flows_out() -> None:
    swap = {
        "npv": 1.0,
        "extras": {"fair_rate": 0.025},
        "leg_npvs": [{"npv": -2.0, "role": "fixed"}],
        "fixed_leg_flows": [{"amount": 1}],
        "floating_leg_flows": [],
        "fair_spread": None,
    }
    assert measures_of(swap) == {
        "extras": {"fair_rate": 0.025},
        "leg_npvs": [{"npv": -2.0, "role": "fixed"}],
    }
    bond = {"npv": 1.0, "clean_price": 101.1, "cashflows": [], "accrued": 0.5}
    assert measures_of(bond) == {"clean_price": 101.1, "accrued": 0.5}


def test_commodity_result_is_unwrapped() -> None:
    commodity = {
        "as_of": "2026-11-13",
        "result": {"npv": 5.0, "fair_spread": 0.1, "legs": [{"npv": 3.0, "flows": [{"a": 1}]}]},
    }
    assert measures_of(commodity) == {"fair_spread": 0.1, "legs": [{"npv": 3.0}]}


def test_currency_from_result_else_trade() -> None:
    assert currency_of({"npv": 1.0, "reporting_currency": "usd"}, "EUR") == "USD"
    assert currency_of({"npv": 1.0}, "EUR") == "EUR"
    assert currency_of({"npv": 1.0, "currency": "not a code"}, None) is None


@pytest.mark.parametrize(
    ("error", "status"),
    [
        ({"status_code": 422, "code": "x", "error": "m"}, "refused"),
        ({"status_code": 404, "code": "x", "error": "m"}, "refused"),
        ({"status_code": 502, "code": "engine_unavailable", "error": "m"}, "failed"),
        ({"code": "engine_invalid_request", "message": "m"}, "refused"),
        ({"code": "npv_missing", "message": "m"}, "failed"),
        ({"code": "http_503", "message": "m"}, "failed"),
    ],
)
def test_failure_status(error: dict[str, object], status: str) -> None:
    found = error_of({"error": error})
    assert found is not None
    assert found[0] == status
    assert found[1].message == "m"


def test_result_row_has_no_error() -> None:
    assert error_of({"npv": 1.0}) is None


def test_sort() -> None:
    assert parse_valuation_sort(None) == ("v.as_of", True)
    assert parse_valuation_sort("priced_at") == ("v.created_at", False)
    assert parse_valuation_sort("-npv") == ("v.npv", True)
    with pytest.raises(HTTPException) as caught:
        parse_valuation_sort("name")
    assert caught.value.status_code == 422
