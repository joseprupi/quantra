"""Commodity swap refusals name what the portal attaches them to; summary lists answer.

* a ``common_pricing`` refusal names the leg (``leg``, ``leg_field``,
  ``leg_cause``), from the engine's sentence or, failing that, the trade;
* ``MonthNotListed`` carries ``contract_id``, ``date``, the ``month`` not
  listed (one price per period) or ``nearby`` + ``last_listed_month`` (a
  nearby past the listing), and the curve it is about;
* ``GET /v1/commodity-swaps|commodity-curves|commodity-spot-prices?fields=summary``
  answers 200 with the scalar columns (was 500: the typed JSON columns were
  filled with ``{}``).
"""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime
from http import HTTPStatus
from typing import Any

import pytest
from fastapi.testclient import TestClient

from quantra_common.engine_client import EngineRpc
from quantra_common.engine_client.errors import EngineRpcError
from quantra_orchestrator.commodities import engine_map

from .test_commodity_api import (
    AS_OF,
    CURVE,
    SWAP,
    H,
    _FakeEngineClient,
    _ro_handler,
    client_factory,  # noqa: F401 -- pytest fixture
)
from .test_commodity_c4 import _handler
from .test_data_contract import KEY, app, client  # noqa: F401 -- pytest fixtures

TRAILER = "quantra-error-details-bin"

# The engine's sentences (0.17.0-commodities.4, src/commodities/commodity_swap.cpp,
# commodity_futures_contract.cpp) as the evaluator qualifies them.
COMMON_FIXED = "swaps[0].commodity_swap.common_pricing needs two floating legs (leg1 is fixed)"
COMMON_ONE_PRICE = (
    "swaps[0].commodity_swap.common_pricing needs pricing days on both legs; leg2 reads one "
    "price per period"
)
NEARBY_PAST = (
    "swaps[0].commodity_swap.leg2.periods[1] (2027-01-01 to 2027-01-31): commodity contract "
    "'SYN_CL': pricing day 2027-01-25 needs nearby 1 after the last listed month 2026-12"
)
NOT_LISTED = (
    "swaps[0].commodity_swap.leg2.periods[1] (2027-01-01 to 2027-01-31): commodity contract "
    "'SYN_CL' does not list 2027-01, the month of the period's last day (one price per period)"
)


def _common_details() -> dict[str, Any]:
    return {"reason": "InvalidInput", "swap": 0, "path": "swaps[0].commodity_swap.common_pricing"}


# ---------------------------------------------------------------------------
# engine_map
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("message", "leg", "leg_field", "cause"),
    [
        (COMMON_FIXED, "leg1", "leg1.price_type", "fixed"),
        (COMMON_ONE_PRICE, "leg2", "leg2.price.observation", "one_price_per_period"),
    ],
)
def test_common_pricing_names_the_leg_from_the_sentence(
    message: str, leg: str, leg_field: str, cause: str
) -> None:
    for engine in (_common_details(), None):
        d = engine_map.swap_refusal_details(message, engine_details=engine)
        assert d["field"] == "common_pricing"
        assert (d["leg"], d["leg_field"], d["leg_cause"]) == (leg, leg_field, cause)


def test_common_pricing_leg_from_the_trade_follows_the_engine_order() -> None:
    assert engine_map.common_pricing_leg((False, True), (True, False))["leg"] == "leg2"
    assert engine_map.common_pricing_leg((False, False), (False, True)) == {
        "leg": "leg2",
        "leg_field": "leg2.price.observation",
        "leg_cause": "one_price_per_period",
    }
    assert engine_map.common_pricing_leg((False, False), (False, False)) == {}


def test_month_not_listed_nearby_past_the_listing() -> None:
    engine = {
        "reason": "MonthNotListed",
        "swap": 0,
        "path": "swaps[0].commodity_swap.leg2.periods[1]",
        "date": "2027-01-25",
        "contract_id": "SYN_CL",
    }
    d = engine_map.swap_refusal_details(NEARBY_PAST, engine_details=engine)
    assert d["field"] == "leg2.periods[1]"
    assert (d["contract_id"], d["date"], d["nearby"], d["last_listed_month"]) == (
        "SYN_CL",
        "2027-01-25",
        1,
        "2026-12",
    )
    assert "month" not in d  # the month the read needs is past the listing
    # The sentence alone (no transport details) gives the same data.
    d = engine_map.swap_refusal_details(NEARBY_PAST)
    assert (d["source"], d["reason"], d["contract_id"], d["last_listed_month"]) == (
        "parsed",
        "MonthNotListed",
        "SYN_CL",
        "2026-12",
    )


def test_month_not_listed_one_price_per_period() -> None:
    engine = {
        "reason": "MonthNotListed",
        "swap": 0,
        "path": "swaps[0].commodity_swap.leg2.periods[1]",
        "month": "2027-01",
        "contract_id": "SYN_CL",
    }
    d = engine_map.swap_refusal_details(NOT_LISTED, engine_details=engine)
    assert (d["month"], d["contract_id"], d["period_index"]) == ("2027-01", "SYN_CL", 1)
    d = engine_map.swap_refusal_details(NOT_LISTED)
    assert (d["reason"], d["month"], d["contract_id"]) == ("MonthNotListed", "2027-01", "SYN_CL")
    # The engine's own month is never overridden by the sentence.
    d = engine_map.swap_refusal_details(NOT_LISTED, engine_details={**engine, "month": "2027-02"})
    assert d["month"] == "2027-02"


# ---------------------------------------------------------------------------
# Route
# ---------------------------------------------------------------------------


def _refusal(message: str, details: dict[str, Any] | None) -> EngineRpcError:
    return EngineRpcError(
        "engine RPC failed",
        code="INVALID_ARGUMENT",
        details=message,
        trailers={TRAILER: json.dumps(details)} if details is not None else {},
    )


def test_route_common_pricing_leg_from_the_trade(client_factory: Any) -> None:  # noqa: F811
    # A sentence that does not name the leg: the trade's fixed leg1 is the one.
    error = _refusal(
        "swaps[0].commodity_swap.common_pricing: common pricing needs two floating legs",
        _common_details(),
    )
    tc = client_factory(
        _FakeEngineClient({EngineRpc.PRICE_COMMODITY_SWAP: error}),
        handler=_handler(common_pricing=True),
    )
    resp = tc.post(
        "/v1/price/swap/commodity", json={"commodity_swap_id": str(SWAP), "as_of": AS_OF}, headers=H
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    detail = resp.json()["details"][0]
    assert (detail["field"], detail["leg"], detail["leg_field"], detail["leg_cause"]) == (
        "common_pricing",
        "leg1",
        "leg1.price_type",
        "fixed",
    )


def test_route_month_not_listed_names_the_curve(client_factory: Any) -> None:  # noqa: F811
    error = _refusal(
        NOT_LISTED,
        {
            "reason": "MonthNotListed",
            "swap": 0,
            "path": "swaps[0].commodity_swap.leg2.periods[1]",
            "month": "2027-01",
            "contract_id": "SYN_CL",
        },
    )
    tc = client_factory(
        _FakeEngineClient({EngineRpc.PRICE_COMMODITY_SWAP: error}), handler=_ro_handler()
    )
    resp = tc.post(
        "/v1/price/swap/commodity", json={"commodity_swap_id": str(SWAP), "as_of": AS_OF}, headers=H
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    body = resp.json()
    assert body["code"] == "commodity_swap_refused"
    detail = body["details"][0]
    assert (detail["reason"], detail["field"], detail["month"], detail["contract_id"]) == (
        "MonthNotListed",
        "leg2.periods[1]",
        "2027-01",
        "SYN_CL",
    )
    assert (detail["commodity_curve"], detail["commodity_curve_id"]) == (
        "SYN_CL stored",
        str(CURVE),
    )


# ---------------------------------------------------------------------------
# fields=summary
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("path", "table", "row"),
    [
        ("/v1/commodity-swaps", "commodity_swaps", {"name": "s", "common_pricing": True}),
        (
            "/v1/commodity-curves",
            "commodity_curves",
            {
                "name": "c",
                "currency": "USD",
                "unit": "bbl",
                "as_of_date": "2026-11-13",
                "rule": None,
                "interpolation": None,
                "extrapolate_flat": False,
            },
        ),
        (
            "/v1/commodity-spot-prices",
            "commodity_spot_prices",
            {
                "name": "p",
                "currency": "USD",
                "unit": None,
                "as_of_date": "2026-11-13",
                "pricing_calendar": "NullCalendar",
                "interpolation": "Linear",
                "extrapolate_flat": True,
                "rule": None,
            },
        ),
    ],
)
def test_summary_list_leaves_the_json_columns_out(
    client: TestClient,  # noqa: F811
    fake_ro_engine: Any,
    path: str,
    table: str,
    row: dict[str, Any],
) -> None:
    now = datetime(2026, 11, 20, tzinfo=UTC)
    stored = {"id": str(uuid.uuid4()), "created_at": now, "updated_at": now, "deleted_at": None}
    stored.update(row)
    fake_ro_engine.set_handler(lambda sql, _p: [dict(stored)] if f"FROM app.{table}" in sql else [])
    resp = client.get(f"{path}?fields=summary", headers=KEY)
    assert resp.status_code == HTTPStatus.OK, resp.text
    (item,) = resp.json()["items"]
    assert item["id"] == stored["id"]
    assert item["name"] == row["name"]
    for json_column in ("leg1", "leg2", "contract", "average_quotes", "basis", "points"):
        assert json_column not in item
