"""The commodity mapping module: engine shapes and refused-build details.

The refused-build sentences are the engine's own (``src/commodities/
commodity_curve_build.cpp`` of the 0.17 preview); both paths are covered:
structured engine details (``source: "engine"``) and the parsed sentence
(``source: "parsed"``).
"""

from __future__ import annotations

from typing import Any

import pytest

from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client.fb_json import decode, pack
from quantra_orchestrator.commodities import engine_map
from quantra_orchestrator.commodities.schemas import (
    CommodityCurveBody,
    CommoditySwapLeg,
    SpotPriceBody,
)

CONFLICT = (
    "curves[0].average_quotes[1]: conflicts with the other quotes: they imply "
    "61.1789473684, it quotes 60.8105263158, a gap of -0.368421052633 (it is "
    "determined by 2027-01, 2027-03, average_quotes[0])"
)


def _curve(**overrides: Any) -> CommodityCurveBody:
    body: dict[str, Any] = {
        "name": "SYN_CL",
        "currency": "USD",
        "unit": "bbl",
        "as_of_date": "2026-11-13",
        "contract": {
            "id": "SYN_CL",
            "pricing_calendar": "WeekendsOnly",
            "months": [
                {"month": "2026-12", "last_trade_date": "2026-11-20", "price": 60.0},
                {"month": "2027-01", "last_trade_date": "2026-12-21"},
                {"month": "2027-02", "last_trade_date": "2027-01-20", "price": 61.0},
            ],
        },
        "interpolation": "Linear",
    }
    body.update(overrides)
    return CommodityCurveBody.model_validate(body)


# ---------------------------------------------------------------------------
# Requests
# ---------------------------------------------------------------------------


def test_curve_build_json_is_the_engine_shape() -> None:
    curve = _curve(
        average_quotes=[
            {
                "price": 53.0,
                "periods": {
                    "start_date": "2027-01-01",
                    "end_date": "2027-03-31",
                    "frequency": "Monthly",
                },
                "nearby": 1,
                "roll_days_before_expiry": 0,
                "quantity_basis": "PerPeriod",
                "payment_calendar": "UnitedStatesSettlement",
                "payment_lag": 5,
                "payment_convention": "Following",
                "discount_curve_id": "aaaaaaaa-0000-0000-0000-000000000001",
            }
        ]
    )
    body = engine_map.curve_build_json(curve, {"aaaaaaaa-0000-0000-0000-000000000001": "WIRE_ID"})
    assert body["contract"]["months"][1] == {"month": "2027-01", "last_trade_date": "2026-12-21"}
    assert "pricing_holidays" not in body["contract"]  # empty list left out
    assert body["interpolation"] == "Linear"
    assert "extrapolate_flat" not in body  # the engine default
    quote = body["average_quotes"][0]
    assert quote["discounting_curve"] == "WIRE_ID"
    assert "discount_curve_id" not in quote

    pricing = PricingT()
    pricing.asOfDate = "2026-11-13"
    root = engine_map.build_request([body], pricing=pricing, include_details=True)
    decoded = decode("BuildCommodityCurvesRequest", pack(root))
    assert decoded["include_details"] is True
    assert decoded["pricing"]["as_of_date"] == "2026-11-13"
    assert decoded["curves"][0]["average_quotes"][0]["discounting_curve"] == "WIRE_ID"
    # Presence kept: a month without a price has none on the wire.
    assert "price" not in decoded["curves"][0]["contract"]["months"][1]


def test_unknown_calendar_is_a_shape_error_with_the_path() -> None:
    curve = _curve(contract={**_curve().contract.model_dump(), "pricing_calendar": "Atlantis"})
    body = engine_map.curve_build_json(curve, {})
    pricing = PricingT()
    pricing.asOfDate = "2026-11-13"
    with pytest.raises(engine_map.EngineShapeError) as info:
        engine_map.build_request([body], pricing=pricing, include_details=False)
    assert info.value.path == "curves[0].contract.pricing_calendar"
    assert engine_map.engine_path_to_field(info.value.path) == "contract.pricing_calendar"


def test_spot_and_leg_json() -> None:
    spot = SpotPriceBody.model_validate(
        {
            "name": "SYN_SPOT",
            "currency": "USD",
            "as_of_date": "2026-11-13",
            "pricing_calendar": "WeekendsOnly",
            "interpolation": "Linear",
            "extrapolate_flat": True,
            "points": [{"date": "2026-11-15", "price": 59.5}],
        }
    )
    assert engine_map.spot_json(spot) == {
        "id": "SYN_SPOT",
        "pricing_calendar": "WeekendsOnly",
        "interpolation": "Linear",
        "points": [{"date": "2026-11-15", "price": 59.5}],
        "extrapolate_flat": True,
    }
    leg = CommoditySwapLeg.model_validate(
        {
            "pay_receive": "Receive",
            "periods": {
                "start_date": "2027-01-01",
                "end_date": "2027-06-30",
                "frequency": "Monthly",
            },
            "quantity": {"value": 10000.0, "basis": "PerPeriod"},
            "price_type": "FuturesFloatingPrice",
            "price": {"contract_id": "SYN_CL", "nearby": 1, "roll_days_before_expiry": 0},
            "payment_calendar": "UnitedStatesSettlement",
            "payment_lag": 5,
            "payment_convention": "Following",
            "discounting_curve": "USD_OIS",
        }
    )
    out = engine_map.leg_json(
        leg, engine_map.LegRefs(discounting_curve="WIRE", contract_id="SYN_CL")
    )
    assert out["price"] == {
        "contract_id": "SYN_CL",
        "nearby": 1,
        "roll_days_before_expiry": 0,
        "spread": 0.0,
    }
    assert out["discounting_curve"] == "WIRE"
    assert out["quantity"] == {"value": 10000.0, "basis": "PerPeriod"}


# ---------------------------------------------------------------------------
# Refused builds: parsed sentence
# ---------------------------------------------------------------------------


def test_conflict_sentence_is_parsed() -> None:
    d = engine_map.refusal_details(CONFLICT)
    assert d["source"] == "parsed"
    assert d["reason"] == "QuoteConflict"
    assert d["path"] == "curves[0].average_quotes[1]"
    assert d["field"] == "average_quotes[1]"
    assert d["curve"] == 0
    assert d["average_quote"] == 1
    assert d["implied_value"] == pytest.approx(61.1789473684)
    assert d["quoted_value"] == pytest.approx(60.8105263158)
    assert d["gap"] == pytest.approx(-0.368421052633)
    assert d["depends_on"] == [{"month": "2027-01"}, {"month": "2027-03"}, {"average_quote": 0}]
    assert d["message"] == CONFLICT


def test_transport_wrapping_is_removed() -> None:
    d = engine_map.refusal_details(f"engine RPC failed: INVALID_ARGUMENT ({CONFLICT})")
    assert d["reason"] == "QuoteConflict"
    assert engine_map.refusal_message(f"engine RPC failed: INVALID_ARGUMENT ({CONFLICT})") == (
        CONFLICT
    )


@pytest.mark.parametrize(
    ("sentence", "reason", "field", "months"),
    [
        (
            "curves[0].rule is required: the quotes do not determine 2027-02, 2027-03 "
            "(3 months, 2 independent quotes); give Flat or Smooth",
            "RuleRequired",
            "rule",
            ["2027-02", "2027-03"],
        ),
        (
            "curves[0].rule Flat cannot resolve these quotes: one price per group of months "
            "touched by the same quotes still leaves 2027-04, 2027-05 undetermined",
            "FlatCannotResolve",
            "rule",
            ["2027-04", "2027-05"],
        ),
        (
            "curves[0].rule Smooth has no unique solution: the quotes leave 2027-01, 2027-02 "
            "free in a way the second differences do not fix (they need a level and a slope); "
            "use Flat",
            "SmoothNotUnique",
            "rule",
            ["2027-01", "2027-02"],
        ),
        (
            "curves[0].contract.months[13] (2027-12): last_trade_date 2027-11-19 is after the "
            "last quoted live month (2026-11-20 to 2027-08-20) and extrapolate_flat is false",
            "MonthOutsideRange",
            "contract.months[13]",
            ["2027-12"],
        ),
        (
            "curves[0].contract.months[3] (2027-02): price 0 must be > 0 for interpolation "
            "LogLinear (it reads log prices)",
            "NonPositivePrice",
            "contract.months[3]",
            ["2027-02"],
        ),
    ],
)
def test_reason_sentences(sentence: str, reason: str, field: str, months: list[str]) -> None:
    d = engine_map.refusal_details(sentence)
    assert d["source"] == "parsed"
    assert d["reason"] == reason
    assert d["field"] == field
    assert d["months"] == months


def test_no_live_month_and_input_mistakes() -> None:
    d = engine_map.refusal_details(
        "curves[0].average_quotes[2]: no live month: every pricing day it averages is a "
        "fixing or every period is already paid, so it constrains no price"
    )
    assert (d["reason"], d["field"], d["average_quote"]) == (
        "QuoteHasNoLiveMonth",
        "average_quotes[2]",
        2,
    )

    d = engine_map.refusal_details("curves[0].contract.months[2].last_trade_date is required")
    assert (d["reason"], d["field"]) == ("InvalidInput", "contract.months[2]")
    assert d["path"] == "curves[0].contract.months[2].last_trade_date"

    d = engine_map.refusal_details(
        "curves[0].interpolation is required: live months without a price (2027-01, "
        "2027-02) are filled from the quoted live months"
    )
    assert (d["reason"], d["field"], d["months"]) == (
        "InterpolationRequired",
        "interpolation",
        ["2027-01", "2027-02"],
    )

    d = engine_map.refusal_details(
        "curves[0].average_quotes[2].discounting_curve: discounting curve not found: X",
        not_found=True,
    )
    assert (d["reason"], d["field"]) == ("NotFound", "average_quotes[2]")


@pytest.mark.parametrize("garbage", ["", "???", "curves[x]: (", "a gap of (", "\x00" * 3])
def test_parse_never_raises(garbage: str) -> None:
    d = engine_map.refusal_details(garbage)
    assert d["source"] == "parsed"
    assert d["reason"] == "InvalidInput"


# ---------------------------------------------------------------------------
# Refused builds: the engine's structured details
# ---------------------------------------------------------------------------


def test_engine_details_win_over_the_sentence() -> None:
    engine = {
        "reason": "QuoteConflict",
        "curve": 0,
        "average_quote": 1,
        "implied_value": 61.1789473684,
        "quoted_value": 60.8105263158,
        "gap": -0.368421052633,
        "depends_on": [{"month": "2027-01"}, {"month": "2027-03"}, {"average_quote": 0}],
    }
    d = engine_map.refusal_details(CONFLICT, engine_details=engine)
    assert d["source"] == "engine"
    assert d["reason"] == "QuoteConflict"
    assert d["field"] == "average_quotes[1]"
    assert d["depends_on"] == engine["depends_on"]
    assert d["message"] == CONFLICT


def test_engine_details_with_a_path_fill_the_field() -> None:
    d = engine_map.refusal_details(
        "curves[0].average_quotes[1].price must be finite",
        engine_details={"path": "curves[0].average_quotes[1].price", "curve": 0},
    )
    assert d["source"] == "engine"
    assert d["reason"] == "InvalidInput"
    assert d["field"] == "average_quotes[1]"
    assert d["path"] == "curves[0].average_quotes[1].price"


def test_engine_details_as_the_engine_sends_them_over_grpc() -> None:
    """Captured from the engine (trailer ``quantra-error-details-bin``), case B."""

    raw = (
        b'{"reason": "QuoteConflict", "curve": 0, "path": "curves[0].average_quotes[3]", '
        b'"average_quote": 3, "implied_value": 57.02460265612104, "quoted_value": 58, '
        b'"gap": 0.97539734387896004, "depends_on": [{"average_quote": 0}, '
        b'{"average_quote": 1}, {"average_quote": 2}]}'
    )
    found = engine_map.engine_details_from_trailer(raw)
    assert found is not None
    d = engine_map.refusal_details(
        "curves[0].average_quotes[3]: conflicts ...", engine_details=found
    )
    assert d["source"] == "engine"
    assert d["field"] == "average_quotes[3]"
    assert d["path"] == "curves[0].average_quotes[3]"
    assert d["implied_value"] == 57.02460265612104
    assert d["depends_on"][2] == {"average_quote": 2}


def test_engine_details_from_a_trailer() -> None:
    body = (
        b'{"error": "x", "code_name": "INVALID_ARGUMENT", "message": "x", '
        b'"details": {"reason": "RuleRequired", "curve": 0, "months": ["2027-02"]}}'
    )
    found = engine_map.engine_details_from_trailer(body)
    assert found == {"reason": "RuleRequired", "curve": 0, "months": ["2027-02"]}
    assert engine_map.engine_details_from_trailer(b"\x08\x03\x12") is None
    assert engine_map.engine_details_from_trailer("not json") is None
    d = engine_map.refusal_details("curves[0].rule is required: ...", engine_details=found)
    assert (d["source"], d["reason"], d["field"]) == ("engine", "RuleRequired", "rule")
