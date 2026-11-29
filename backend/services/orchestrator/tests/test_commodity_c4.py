"""Engine 0.17.0-commodities.4 in the platform.

Common pricing, one price per period, basis spot prices (quotes by date),
spread quotes (``versus_base``), curve builds inside the swap request
(``quote_deltas``, ``curve_builds``), the plain field paths of the engine's
messages and the swap refusals (``commodity_swap_refused``). Same harness as
``test_commodity_api`` / ``test_commodity_spot_basis``; the numbers are checked
live against the engine (report).
"""

from __future__ import annotations

import copy
import json
import uuid
from typing import Any

import pytest
from pydantic import ValidationError

from quantra_common.engine_client import EngineRpc
from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client.errors import EngineRpcError
from quantra_common.engine_client.fb_json import decode, from_json, pack
from quantra_orchestrator.commodities import engine_map
from quantra_orchestrator.commodities.schemas import (
    BASE_SIDE_WITHOUT_SPREAD,
    SPOT_FIELD_FORBIDDEN,
    AverageQuote,
    CommoditySwapCreate,
    CommoditySwapLeg,
    CommoditySwapTrade,
    FuturesPrice,
    SpotPriceBody,
    SpotPriceCreate,
)

from .test_commodity_api import (
    AS_OF,
    DISC,
    SPOT,
    SWAP,
    H,
    _disc_row,
    _FakeEngineClient,
    _leg,
    client_factory,  # noqa: F401 -- pytest fixture
)
from .test_commodity_spot_basis import _row, _spot_body

BASE_SPOT = uuid.UUID("ffffffff-0000-0000-0000-0000000000c1")

SPOT_BASIS = {
    "base_commodity_spot_price_id": str(BASE_SPOT),
    "quotes": [{"date": "2026-11-30", "value": 0.4}],
}


def _base_spot_body() -> dict[str, Any]:
    return _spot_body(
        name="SYN_SPOT base",
        points=[{"date": "2026-11-15", "price": 59.5}, {"date": "2027-03-15", "price": 60.5}],
        average_quotes=[],
        extrapolate_flat=True,
    )


def _loc_body(**overrides: Any) -> dict[str, Any]:
    body = _spot_body(
        name="SYN_SPOT_LOC",
        points=[{"date": "2026-11-30"}, {"date": "2026-12-31"}, {"date": "2027-01-29"}],
        average_quotes=[
            {
                "price": 0.45,
                "versus_base": True,
                "periods": {
                    "start_date": "2026-12-01",
                    "end_date": "2026-12-31",
                    "frequency": "Once",
                },
            }
        ],
        extrapolate_flat=True,
        basis=copy.deepcopy(SPOT_BASIS),
    )
    body.update(overrides)
    return body


def _handler(*, leg2: dict[str, Any] | None = None, common_pricing: bool = False) -> Any:
    def handle(sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        rid = str(params.get("resource_id"))
        if "FROM app.commodity_spot_prices" in sql:
            if rid == str(SPOT):
                return [_row(_loc_body(), SPOT)]
            if rid == str(BASE_SPOT):
                return [_row(_base_spot_body(), BASE_SPOT)]
        if "FROM app.curves" in sql and rid == str(DISC):
            return [_disc_row()]
        if "FROM app.commodity_swaps" in sql and rid == str(SWAP):
            spot_leg = _leg("CommodityFixedPrice", "Receive")
            spot_leg["price_type"] = "SpotFloatingPrice"
            spot_leg["price"] = {"spot_price_id": str(SPOT), "spread": 0.0}
            return [
                {
                    "id": str(SWAP),
                    "name": "swap",
                    "leg1": _leg("CommodityFixedPrice", "Pay"),
                    "leg2": leg2 or spot_leg,
                    "common_pricing": common_pricing,
                    "created_at": "2026-11-19T00:00:00Z",
                    "updated_at": "2026-11-19T00:00:00Z",
                    "deleted_at": None,
                }
            ]
        return []

    return handle


def _swap_answer(
    builds: list[dict[str, Any]], quote_deltas: list[dict[str, Any]] | None = None
) -> bytes:
    swap: dict[str, Any] = {
        "npv": 42.0,
        "fair_fixed_price": 60.5,
        "legs": [{"npv": -1.0}, {"npv": 43.0}],
    }
    if quote_deltas is not None:
        swap["quote_deltas"] = quote_deltas
    return pack(from_json("PriceCommoditySwapResponse", {"swaps": [swap], "curve_builds": builds}))


def _summary(entry_id: str) -> dict[str, Any]:
    return {
        "id": entry_id,
        "status": "Unique",
        "max_repricing_difference": 0.0,
        "max_sensitivity": 1.5,
    }


# ---------------------------------------------------------------------------
# Entities
# ---------------------------------------------------------------------------


def test_one_price_per_period_needs_no_nearby_daily_average_does() -> None:
    price = FuturesPrice.model_validate(
        {"contract_id": "SYN_AVG", "observation": "OnePricePerPeriod", "spread": 0.0}
    )
    assert price.nearby is None
    with pytest.raises(ValidationError, match="nearby and roll_days_before_expiry"):
        FuturesPrice.model_validate({"contract_id": "SYN_CL"})
    assert (
        FuturesPrice.model_validate(
            {"contract_id": "SYN_CL", "nearby": 1, "roll_days_before_expiry": 0}
        ).observation
        is None
    )


def test_common_pricing_round_trips_on_the_swap() -> None:
    leg = _leg("CommodityFixedPrice", "Pay")
    other = _leg("FuturesFloatingPrice", "Receive")
    created = CommoditySwapCreate.model_validate(
        {"name": "cp", "leg1": leg, "leg2": other, "common_pricing": True}
    )
    assert created.common_pricing is True
    assert CommoditySwapTrade.model_validate({"leg1": leg, "leg2": other}).common_pricing is False


def test_spread_quote_base_side_goes_with_versus_base() -> None:
    quote = {
        "price": 0.8,
        "nearby": 1,
        "roll_days_before_expiry": 0,
        "periods": {"start_date": "2027-01-01", "end_date": "2027-03-31", "frequency": "Once"},
    }
    ok = AverageQuote.model_validate(
        {**quote, "versus_base": True, "base_nearby": 1, "base_roll_days_before_expiry": 0}
    )
    assert ok.versus_base is True
    with pytest.raises(ValidationError) as missing:
        AverageQuote.model_validate({**quote, "versus_base": True})
    assert missing.value.errors()[0]["type"] == BASE_SIDE_WITHOUT_SPREAD
    with pytest.raises(ValidationError) as stray:
        AverageQuote.model_validate({**quote, "base_nearby": 1})
    assert stray.value.errors()[0]["type"] == BASE_SIDE_WITHOUT_SPREAD


def test_spot_quote_refuses_a_base_month() -> None:
    body = _loc_body()
    body["average_quotes"][0]["base_nearby"] = 1
    with pytest.raises(ValidationError) as err:
        SpotPriceBody.model_validate(body)
    assert err.value.errors()[0]["type"] == SPOT_FIELD_FORBIDDEN
    assert err.value.errors()[0]["ctx"]["path"] == "average_quotes[0].base_nearby"


def test_spot_basis_needs_one_base_and_stored_rows_use_the_id() -> None:
    body = _loc_body()
    assert SpotPriceCreate.model_validate(body).basis is not None
    inline = _loc_body(basis={"base_spot_id": "SYN_SPOT base", "quotes": []})
    assert SpotPriceBody.model_validate(inline).basis is not None
    with pytest.raises(ValidationError, match="names an inline spot price"):
        SpotPriceCreate.model_validate(inline)
    with pytest.raises(ValidationError, match="exactly one of"):
        SpotPriceBody.model_validate(_loc_body(basis={"quotes": []}))
    assert SpotPriceBody.model_validate(body).needs_build()


# ---------------------------------------------------------------------------
# Mapping
# ---------------------------------------------------------------------------


def test_leg_json_one_price_per_period_sends_no_nearby() -> None:
    leg = _leg("FuturesFloatingPrice", "Receive")
    leg["price"] = {
        "commodity_curve_id": str(uuid.uuid4()),
        "observation": "OnePricePerPeriod",
        "spread": 0.15,
    }
    out = engine_map.leg_json(
        CommoditySwapLeg.model_validate(leg),
        engine_map.LegRefs(discounting_curve="D", contract_id="SYN_AVG"),
    )
    assert out["price"] == {
        "contract_id": "SYN_AVG",
        "spread": 0.15,
        "observation": "OnePricePerPeriod",
    }


def test_swap_request_carries_common_pricing_and_builds() -> None:
    pricing = PricingT()
    pricing.asOfDate = AS_OF
    spot = SpotPriceBody.model_validate(
        _loc_body(basis={"base_spot_id": "SYN_SPOT base", "quotes": SPOT_BASIS["quotes"]})
    )
    pricing.commodity = engine_map.commodity_market([], [], [engine_map.build_entry_json(spot, {})])
    leg = engine_map.leg_json(
        CommoditySwapLeg.model_validate(_leg("CommodityFixedPrice", "Pay")),
        engine_map.LegRefs(discounting_curve="D"),
    )
    root = engine_map.swap_request(
        leg,
        leg,
        pricing=pricing,
        include_flows=False,
        include_observations=False,
        common_pricing=True,
    )
    sent = decode("PriceCommoditySwapRequest", pack(root))
    assert sent["swaps"][0]["commodity_swap"]["common_pricing"] is True
    (build,) = sent["pricing"]["commodity"]["curve_builds"]
    assert build["basis"] == {
        "base": "SYN_SPOT base",
        "quotes": [{"date": "2026-11-30", "value": 0.4}],
    }
    assert build["average_quotes"][0]["versus_base"] is True
    assert "nearby" not in build["average_quotes"][0]


def test_plain_paths_map_to_fields() -> None:
    assert engine_map.engine_path_to_field(
        "pricing.commodity.curve_builds[2].average_quotes[0]"
    ) == ("average_quotes[0]")
    assert engine_map.engine_path_to_field("curves[0].contract.months[3].last_trade_date") == (
        "contract.months[3].last_trade_date"
    )
    d = engine_map.refusal_details(
        "pricing.commodity.curve_builds[1].average_quotes[1].periods[0] (2027-01-01 to "
        "2027-01-31): commodity contract 'SYN_CL': no fixing ...",
        engine_details={
            "reason": "MissingFixing",
            "path": "pricing.commodity.curve_builds[1].average_quotes[1].periods[0]",
            "average_quote": 1,
        },
    )
    assert (d["reason"], d["field"], d["curve"]) == ("MissingFixing", "average_quotes[1]", 1)
    d = engine_map.refusal_details("curves[0].spot.points[2].price is not finite")
    assert d["field"] == "points[2]"


def test_swap_refusal_details_name_the_period() -> None:
    message = (
        "swaps[0].commodity_swap.leg2.periods[4] (2027-05-01 to 2027-05-31): commodity contract "
        "'SYN_BAS': pricing day 2027-05-25 needs nearby 1 after the last listed month 2027-06"
    )
    engine = {
        "reason": "MonthNotListed",
        "swap": 0,
        "path": "swaps[0].commodity_swap.leg2.periods[4]",
        "date": "2027-05-25",
        "contract_id": "SYN_BAS",
    }
    assert engine_map.is_swap_refusal(engine, message)
    d = engine_map.swap_refusal_details(message, engine_details=engine)
    assert d["field"] == "leg2.periods[4]"
    assert d["period_index"] == 4
    assert d["period"] == {"start_date": "2027-05-01", "end_date": "2027-05-31"}
    # Without details (an older transport) the sentence gives the same field.
    d = engine_map.swap_refusal_details(message)
    assert (d["source"], d["field"], d["period_index"]) == ("parsed", "leg2.periods[4]", 4)
    d = engine_map.swap_refusal_details(
        "swaps[0].commodity_swap.leg1.price.contract_id: commodity contract not found: X",
        engine_details={
            "reason": "UnknownContract",
            "swap": 0,
            "path": "swaps[0].commodity_swap.leg1.price.contract_id",
        },
    )
    assert d["field"] == "leg1.price.commodity_curve_id"
    d = engine_map.swap_refusal_details(
        "swaps[0].commodity_swap.common_pricing: a fixed leg ...",
        engine_details={
            "reason": "InvalidInput",
            "swap": 0,
            "path": "swaps[0].commodity_swap.common_pricing",
        },
    )
    assert d["field"] == "common_pricing"
    assert not engine_map.is_swap_refusal(
        {
            "reason": "QuoteConflict",
            "curve": 0,
            "path": "pricing.commodity.curve_builds[0].average_quotes[1]",
        },
        "pricing.commodity.curve_builds[0].average_quotes[1]: conflicts ...",
    )


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


def test_build_basis_spot_builds_its_stored_base_first(client_factory: Any) -> None:  # noqa: F811
    built = [
        {
            "spot": {
                "id": "SYN_SPOT base",
                "pricing_calendar": "WeekendsOnly",
                "interpolation": "Linear",
                "extrapolate_flat": True,
                "points": [
                    {"date": "2026-11-15", "price": 59.5},
                    {"date": "2027-03-15", "price": 60.5},
                ],
            },
            "report": {
                "status": "Unique",
                "unknowns": 0,
                "equations": 2,
                "rank": 2,
                "max_repricing_difference": 0.0,
                "points": [
                    {"date": "2026-11-15", "price": 59.5, "source": "Quoted"},
                    {"date": "2027-03-15", "price": 60.5, "source": "Quoted"},
                ],
            },
        },
        {
            "spot": {
                "id": "SYN_SPOT_LOC",
                "pricing_calendar": "WeekendsOnly",
                "interpolation": "Linear",
                "points": [
                    {"date": "2026-11-30", "price": 60.0},
                    {"date": "2026-12-31", "price": 60.3},
                    {"date": "2027-01-29", "price": 60.4},
                ],
            },
            "report": {
                "status": "Unique",
                "unknowns": 3,
                "equations": 2,
                "rank": 2,
                "max_repricing_difference": 0.0,
                "points": [
                    {
                        "date": "2026-11-30",
                        "price": 60.0,
                        "source": "Basis",
                        "base_price": 59.6,
                        "basis": 0.4,
                        "sensitivities": [
                            {"date": "2026-11-30", "value": 1.0},
                            {"date": "2026-11-15", "value": 0.5, "curve": 0},
                        ],
                    },
                    {"date": "2026-12-31", "price": 60.3, "source": "Solved"},
                    {"date": "2027-01-29", "price": 60.4, "source": "Extrapolated"},
                ],
            },
        },
    ]
    engine = _FakeEngineClient(
        {
            EngineRpc.BUILD_COMMODITY_CURVES: pack(
                from_json("BuildCommodityCurvesResponse", {"curves": built})
            )
        }
    )
    tc = client_factory(engine, handler=_handler())
    resp = tc.post(
        "/v1/commodity-curves/build",
        json={"commodity_spot_price_id": str(SPOT), "include_details": True},
        headers=H,
    )
    assert resp.status_code == 200, resp.text
    out = resp.json()
    sent = decode("BuildCommodityCurvesRequest", engine.calls[0][1])
    assert [c["spot"]["id"] for c in sent["curves"]] == ["SYN_SPOT base", "SYN_SPOT_LOC"]
    assert sent["curves"][1]["basis"]["base"] == "SYN_SPOT base"
    assert out["spot"]["id"] == "SYN_SPOT_LOC"
    (base,) = out["bases"]
    assert base["commodity_spot_price_id"] == str(BASE_SPOT)
    assert base["spot"]["id"] == "SYN_SPOT base"
    point = out["report"]["points"][0]
    assert (point["base_price"], point["basis"]) == (59.6, 0.4)
    own, of_base = point["sensitivities"]
    assert "curve_name" not in own
    assert of_base["curve_name"] == "SYN_SPOT base"
    assert of_base["commodity_spot_price_id"] == str(BASE_SPOT)
    assert of_base["commodity_curve_role"] == "base"


def test_swap_on_basis_spot_builds_base_and_names_quote_deltas(client_factory: Any) -> None:  # noqa: F811
    engine = _FakeEngineClient(
        {
            EngineRpc.PRICE_COMMODITY_SWAP: _swap_answer(
                [_summary("SYN_SPOT base"), _summary("SYN_SPOT_LOC")],
                quote_deltas=[
                    {"curve_id": "SYN_SPOT_LOC", "date": "2026-11-30", "delta": 1.0},
                    {"curve_id": "SYN_SPOT_LOC", "average_quote": 0, "delta": 2.0},
                    {"curve_id": "SYN_SPOT base", "date": "2026-11-15", "delta": 3.0},
                ],
            )
        }
    )
    tc = client_factory(engine, handler=_handler(common_pricing=False))
    resp = tc.post(
        "/v1/price/swap/commodity", json={"commodity_swap_id": str(SWAP), "as_of": AS_OF}, headers=H
    )
    assert resp.status_code == 200, resp.text
    out = resp.json()
    sent = decode("PriceCommoditySwapRequest", engine.calls[0][1])
    builds = sent["pricing"]["commodity"]["curve_builds"]
    # The fully priced base is a build entry too (a finished base), not a spot price.
    assert [b["spot"]["id"] for b in builds] == ["SYN_SPOT base", "SYN_SPOT_LOC"]
    assert "spot_prices" not in sent["pricing"]["commodity"]
    assert [(s["name"], s["role"]) for s in out["spot_prices"]] == [
        ("SYN_SPOT base", "base"),
        ("SYN_SPOT_LOC", "leg"),
    ]
    assert out["spot_prices"][1]["base_spot_price_name"] == "SYN_SPOT base"
    q = out["result"]["quote_deltas"]
    assert [x.get("field") for x in q] == ["basis.quotes[0]", "average_quotes[0]", "points[0]"]
    assert q[0]["commodity_spot_price_id"] == str(SPOT)
    assert q[2]["commodity_spot_price_id"] == str(BASE_SPOT)
    assert {x["kind"] for x in q} == {"spot_price"}
    assert [b["role"] for b in out["curve_builds"]] == ["base", "leg"]


def test_swap_refusal_is_typed_with_the_period(client_factory: Any) -> None:  # noqa: F811
    message = "swaps[0].commodity_swap.common_pricing: common pricing needs two floating legs"
    error = EngineRpcError(
        "engine RPC failed",
        code="INVALID_ARGUMENT",
        details=message,
        trailers={
            "quantra-error-details-bin": json.dumps(
                {
                    "reason": "InvalidInput",
                    "swap": 0,
                    "path": "swaps[0].commodity_swap.common_pricing",
                }
            )
        },
    )
    tc = client_factory(
        _FakeEngineClient({EngineRpc.PRICE_COMMODITY_SWAP: error}),
        handler=_handler(common_pricing=True),
    )
    resp = tc.post(
        "/v1/price/swap/commodity", json={"commodity_swap_id": str(SWAP), "as_of": AS_OF}, headers=H
    )
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "commodity_swap_refused"
    assert body["error_type"] == "engine_invalid_request"
    detail = body["details"][0]
    assert (detail["reason"], detail["field"], detail["source"]) == (
        "InvalidInput",
        "common_pricing",
        "engine",
    )


def test_build_refusal_inside_the_swap_is_the_builds(client_factory: Any) -> None:  # noqa: F811
    message = "pricing.commodity.curve_builds[1].basis.quotes[0]: date 2026-11-30 also has a price"
    error = EngineRpcError(
        "engine RPC failed",
        code="INVALID_ARGUMENT",
        details=message,
        trailers={
            "quantra-error-details-bin": json.dumps(
                {
                    "reason": "BasisAndPrice",
                    "curve": 1,
                    "date": "2026-11-30",
                    "path": "pricing.commodity.curve_builds[1].basis.quotes[0]",
                }
            )
        },
    )
    tc = client_factory(
        _FakeEngineClient({EngineRpc.PRICE_COMMODITY_SWAP: error}), handler=_handler()
    )
    resp = tc.post(
        "/v1/price/swap/commodity", json={"commodity_swap_id": str(SWAP), "as_of": AS_OF}, headers=H
    )
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "commodity_curve_build_refused"
    detail = body["details"][0]
    assert detail["field"] == "basis.quotes[0]"
    assert detail["commodity_curve"] == "SYN_SPOT_LOC"
    assert detail["commodity_spot_price_id"] == str(SPOT)
    assert detail["entry_kind"] == "spot_price"
