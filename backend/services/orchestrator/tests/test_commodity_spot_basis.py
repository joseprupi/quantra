"""Spot price builds and basis contracts (engine 0.17.0-commodities.3).

Mapping (``engine_map``), entity validation, and the two routes over the same
harness as ``test_commodity_api`` (fake engine answering per RPC with canned
FlatBuffers, ``FakeEngine`` rows). The numbers are checked live against the
engine (report).
"""

from __future__ import annotations

import copy
import json
import uuid
from datetime import date
from typing import Any

import pytest
from pydantic import ValidationError

from quantra_common.engine_client import EngineRpc
from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client.errors import EngineRpcError
from quantra_common.engine_client.fb_json import decode, from_json, pack
from quantra_orchestrator.commodities import engine_map
from quantra_orchestrator.commodities.schemas import (
    SPOT_FIELD_FORBIDDEN,
    CommodityCurveBody,
    CommodityCurveBuildRequest,
    CommodityCurveCreate,
    CommodityCurveReport,
    SpotPriceBody,
    SpotPriceCreate,
)

from .test_commodity_api import (
    AS_OF,
    CONTRACT,
    CURVE,
    DISC,
    REPORT,
    SPOT,
    SWAP,
    H,
    _curve_row,
    _disc_row,
    _FakeEngineClient,
    _leg,
    client_factory,  # noqa: F401 -- pytest fixture
)

BASE = uuid.UUID("eeeeeeee-0000-0000-0000-0000000000c1")

BASE_CONTRACT: dict[str, Any] = {
    "id": "SYN_CL",
    "pricing_calendar": "WeekendsOnly",
    "months": [
        {"month": "2026-12", "last_trade_date": "2026-11-20", "price": 60.0},
        {"month": "2027-01", "last_trade_date": "2026-12-21", "price": 60.4},
    ],
}
BASIS_CONTRACT: dict[str, Any] = {
    "id": "SYN_BAS",
    "pricing_calendar": "WeekendsOnly",
    "months": [
        {"month": "2026-12", "last_trade_date": "2026-11-24"},
        {"month": "2027-01", "last_trade_date": "2026-12-23"},
    ],
}
BASIS: dict[str, Any] = {
    "base_commodity_curve_id": str(BASE),
    "base_price": "SameMonth",
    "quotes": [{"month": "2026-12", "value": 0.8}, {"month": "2027-01", "value": 0.75}],
}
BUILT_BASIS = copy.deepcopy(BASIS_CONTRACT)
BUILT_BASIS["months"][0]["price"] = 60.8
BUILT_BASIS["months"][1]["price"] = 61.15
BASIS_REPORT: dict[str, Any] = {
    "status": "Unique",
    "unknowns": 2,
    "equations": 2,
    "rank": 2,
    "max_repricing_difference": 0.0,
    "months": [
        {"month": "2026-12", "price": 60.8, "source": "Basis", "base_price": 60.0, "basis": 0.8},
        {"month": "2027-01", "price": 61.15, "source": "Basis", "base_price": 60.4, "basis": 0.75},
    ],
}
BASE_REPORT: dict[str, Any] = {
    "status": "Unique",
    "unknowns": 2,
    "equations": 2,
    "rank": 2,
    "max_repricing_difference": 0.0,
    "months": [
        {"month": "2026-12", "price": 60.0, "source": "Quoted"},
        {"month": "2027-01", "price": 60.4, "source": "Quoted"},
    ],
}

SPOT_POINTS: list[dict[str, Any]] = [
    {"date": "2026-11-30", "price": 60.0},
    {"date": "2026-12-31"},
    {"date": "2027-01-31"},
]
SPOT_QUOTES: list[dict[str, Any]] = [
    {
        "price": 60.2,
        "periods": {"start_date": "2026-12-01", "end_date": "2026-12-31", "frequency": "Once"},
    },
    {
        "price": 60.6,
        "periods": {"start_date": "2027-01-01", "end_date": "2027-01-31", "frequency": "Once"},
    },
]
BUILT_SPOT: dict[str, Any] = {
    "id": "SYN_SPOT built",
    "pricing_calendar": "WeekendsOnly",
    "interpolation": "Linear",
    "points": [
        {"date": "2026-11-30", "price": 60.0},
        {"date": "2026-12-31", "price": 60.4},
        {"date": "2027-01-31", "price": 60.8},
    ],
}
SPOT_REPORT: dict[str, Any] = {
    "status": "Unique",
    "unknowns": 3,
    "equations": 3,
    "rank": 3,
    "max_repricing_difference": 0.0,
    "points": [
        {"date": "2026-11-30", "price": 60.0, "source": "Quoted"},
        {"date": "2026-12-31", "price": 60.4, "source": "Solved"},
        {"date": "2027-01-31", "price": 60.8, "source": "Solved"},
    ],
    "average_quotes": [
        {"repriced": 60.2, "difference": 0.0, "status": "Used"},
        {"repriced": 60.6, "difference": 0.0, "status": "Used"},
    ],
}


def _spot_body(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "name": "SYN_SPOT built",
        "currency": "USD",
        "unit": "bbl",
        "as_of_date": AS_OF,
        "pricing_calendar": "WeekendsOnly",
        "interpolation": "Linear",
        "points": copy.deepcopy(SPOT_POINTS),
        "average_quotes": copy.deepcopy(SPOT_QUOTES),
    }
    body.update(overrides)
    return body


def _basis_curve_body(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "name": "SYN_BAS basis",
        "currency": "USD",
        "unit": "bbl",
        "as_of_date": AS_OF,
        "contract": copy.deepcopy(BASIS_CONTRACT),
        "basis": copy.deepcopy(BASIS),
    }
    body.update(overrides)
    return body


def _row(body: dict[str, Any], rid: uuid.UUID) -> dict[str, Any]:
    row = {
        **body,
        "id": str(rid),
        "as_of_date": date.fromisoformat(body["as_of_date"]),
        "created_at": "2026-11-19T00:00:00Z",
        "updated_at": "2026-11-19T00:00:00Z",
        "deleted_at": None,
    }
    row.setdefault("average_quotes", [])
    row.setdefault("extrapolate_flat", False)
    if "points" in row:  # a spot price row: every column
        row.setdefault("pricing_holidays", [])
        row.setdefault("fixings", [])
        row.setdefault("rule", None)
    return row


_NO_ROW: dict[str, Any] = {}


def _handler(
    *,
    basis_curve: dict[str, Any] | None = None,
    base_curve: dict[str, Any] | None = None,
    spot: dict[str, Any] | None = None,
    swap_leg2: dict[str, Any] | None = None,
) -> Any:
    def handle(sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        rid = str(params.get("resource_id"))
        if "FROM app.commodity_curves" in sql:
            if rid == str(CURVE):
                return [_row(basis_curve or _basis_curve_body(), CURVE)]
            if rid == str(BASE) and base_curve is not _NO_ROW:
                return [
                    base_curve
                    or _curve_row(
                        id=str(BASE), name="SYN_CL base", contract=BASE_CONTRACT, interpolation=None
                    )
                ]
        if "FROM app.commodity_spot_prices" in sql and rid == str(SPOT):
            return [_row(spot or _spot_body(), SPOT)]
        if "FROM app.curves" in sql and rid == str(DISC):
            return [_disc_row()]
        if "FROM app.commodity_swaps" in sql and rid == str(SWAP):
            return [
                {
                    "id": str(SWAP),
                    "name": "swap",
                    "leg1": _leg("CommodityFixedPrice", "Pay"),
                    "leg2": swap_leg2 or _leg("FuturesFloatingPrice", "Receive"),
                    "created_at": "2026-11-19T00:00:00Z",
                    "updated_at": "2026-11-19T00:00:00Z",
                    "deleted_at": None,
                }
            ]
        return []

    return handle


def _build_answer(entries: list[dict[str, Any]]) -> bytes:
    return pack(from_json("BuildCommodityCurvesResponse", {"curves": entries}))


def _swap_answer(builds: list[dict[str, Any]] | None = None) -> bytes:
    body: dict[str, Any] = {
        "swaps": [{"npv": 42.0, "fair_fixed_price": 60.5, "legs": [{"npv": -1.0}, {"npv": 43.0}]}]
    }
    if builds is not None:
        body["curve_builds"] = builds
    return pack(from_json("PriceCommoditySwapResponse", body))


def _summary(entry_id: str, sens: float = 1.0) -> dict[str, Any]:
    return {
        "id": entry_id,
        "status": "Unique",
        "max_repricing_difference": 0.0,
        "max_sensitivity": sens,
    }


# ---------------------------------------------------------------------------
# Mapping
# ---------------------------------------------------------------------------


def test_spot_build_json_sends_unpriced_points_and_quotes_without_nearby() -> None:
    spot = SpotPriceBody.model_validate(_spot_body(rule="Smooth"))
    body = engine_map.spot_build_json(spot, {})
    assert body["spot"]["id"] == "SYN_SPOT built"
    assert body["spot"]["points"][1] == {"date": "2026-12-31"}
    assert body["rule"] == "Smooth"
    assert all(
        "nearby" not in q and "roll_days_before_expiry" not in q for q in body["average_quotes"]
    )
    assert "interpolation" not in body  # the spot's own interpolation is inside ``spot``
    # Packs against the engine schema.
    engine_map.build_request([body], pricing=_pricing(), include_details=True)


def _pricing() -> PricingT:
    p = PricingT()
    p.asOfDate = AS_OF
    return p


def test_curve_build_json_maps_a_stored_base_to_its_contract_id() -> None:
    curve = CommodityCurveBody.model_validate(_basis_curve_body())
    body = engine_map.curve_build_json(curve, {}, {str(BASE): "SYN_CL"})
    assert body["basis"] == {
        "base": "SYN_CL",
        "base_price": "SameMonth",
        "quotes": [{"month": "2026-12", "value": 0.8}, {"month": "2027-01", "value": 0.75}],
    }
    with pytest.raises(engine_map.EngineShapeError):
        engine_map.curve_build_json(curve, {}, {})


def test_curve_build_json_inline_base_and_month_average_fields() -> None:
    basis = {
        "base_contract_id": "SYN_CL",
        "base_price": "MonthAverage",
        "base_nearby": 1,
        "base_roll_days_before_expiry": 0,
    }
    curve = CommodityCurveBody.model_validate(_basis_curve_body(basis=basis))
    body = engine_map.curve_build_json(curve, {})
    assert body["basis"] == {
        "base": "SYN_CL",
        "base_price": "MonthAverage",
        "base_nearby": 1,
        "base_roll_days_before_expiry": 0,
    }
    engine_map.build_request([body], pricing=_pricing(), include_details=False)


def test_new_reasons_are_known() -> None:
    for reason in (
        "DateOutsideRange",
        "NoPricedPoint",
        "UnknownBase",
        "BaseNotContract",
        "BasisCycle",
        "BaseNotDetermined",
        "BasisAndPrice",
        "BasisOnExpiredMonth",
    ):
        assert reason in engine_map.KNOWN_REASONS


@pytest.mark.parametrize(
    ("engine_details", "body", "field"),
    [
        # a spot point's price -> the point row
        (
            {"reason": "InvalidInput", "curve": 0, "path": "curves[0].spot.points[2].price"},
            "spot",
            "points[2]",
        ),
        # a pricing day outside the points: the quote row (the day is not a point)
        (
            {"reason": "DateOutsideRange", "curve": 0, "date": "2027-04-01", "average_quote": 1},
            "spot",
            "average_quotes[1]",
        ),
        # a point to fill outside the determined points: that point
        ({"reason": "DateOutsideRange", "curve": 0, "date": "2027-01-31"}, "spot", "points[2]"),
        # every point open: the engine names ``points``, kept
        (
            {
                "reason": "NoPricedPoint",
                "curve": 0,
                "path": "curves[0].spot.points",
                "dates": ["2026-11-30"],
            },
            "spot",
            "points",
        ),
        (
            {"reason": "BasisAndPrice", "curve": 0, "month": "2027-01"},
            "basis",
            "basis.quotes[1]",
        ),
        (
            {"reason": "BasisCycle", "curve": 0, "path": "curves[0].basis.base", "cycle": [0, 1]},
            "basis",
            "basis.base_commodity_curve_id",
        ),
        (
            {"reason": "UnknownBase", "curve": 0, "path": "curves[0].basis.base"},
            "basis",
            "basis.base_commodity_curve_id",
        ),
        (
            {"reason": "InvalidInput", "curve": 0, "path": "curves[0].basis.quotes[1].value"},
            "basis",
            "basis.quotes[1]",
        ),
        (
            {
                "reason": "BaseNotDetermined",
                "curve": 0,
                "month": "2027-01",
                "base_month": "2026-11",
            },
            "basis",
            "contract.months[1]",
        ),
    ],
)
def test_refusal_fields_with_the_body(
    engine_details: dict[str, Any], body: str, field: str
) -> None:
    details = engine_map.refusal_details("x", engine_details=engine_details)
    target: Any = (
        SpotPriceBody.model_validate(_spot_body())
        if body == "spot"
        else CommodityCurveBody.model_validate(_basis_curve_body())
    )
    engine_map.field_for_body(details, target)
    assert details["field"] == field
    assert details["source"] == "engine"


def test_parsed_conflict_on_a_spot_names_dates() -> None:
    sentence = (
        "curves[0].average_quotes[2]: conflicts with the other quotes: they imply 60.1, it quotes "
        "60.4, a gap of 0.3 (it is determined by 2026-11-30, average_quotes[0])"
    )
    details = engine_map.refusal_details(sentence)
    assert details["reason"] == "QuoteConflict"
    assert details["depends_on"] == [{"date": "2026-11-30"}, {"average_quote": 0}]


def test_field_for_body_never_raises() -> None:
    curve = CommodityCurveBody.model_validate(_basis_curve_body())
    engine_map.field_for_body({"reason": object(), "field": 3, "month": []}, curve)


# ---------------------------------------------------------------------------
# Entity validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("key", ["nearby", "roll_days_before_expiry"])
def test_spot_quote_with_nearby_or_roll_is_refused_naming_the_field(key: str) -> None:
    body = _spot_body()
    body["average_quotes"][1][key] = 1
    with pytest.raises(ValidationError) as info:
        SpotPriceCreate.model_validate(body)
    err = info.value.errors()[0]
    assert err["type"] == SPOT_FIELD_FORBIDDEN
    assert err["ctx"] == {"field": "average_quotes[1]", "path": f"average_quotes[1].{key}"}


def test_spot_needs_build() -> None:
    assert SpotPriceBody.model_validate(_spot_body()).needs_build()
    priced = _spot_body(points=[{"date": "2026-11-30", "price": 60.0}], average_quotes=[])
    assert not SpotPriceBody.model_validate(priced).needs_build()


def test_stored_basis_curve_references_a_stored_base() -> None:
    CommodityCurveCreate.model_validate(_basis_curve_body())
    with pytest.raises(ValidationError, match="base_commodity_curve_id"):
        CommodityCurveCreate.model_validate(
            _basis_curve_body(basis={"base_contract_id": "SYN_CL", "base_price": "SameMonth"})
        )
    with pytest.raises(ValidationError, match="exactly one of base_commodity_curve_id"):
        CommodityCurveBody.model_validate(
            _basis_curve_body(basis={"base_price": "SameMonth", "quotes": []})
        )


def test_build_request_takes_a_curve_or_a_spot() -> None:
    CommodityCurveBuildRequest.model_validate({"commodity_spot_price_id": str(SPOT)})
    # An edited stored entity: id and body together.
    CommodityCurveBuildRequest.model_validate(
        {"commodity_curve_id": str(CURVE), "commodity_curve": _basis_curve_body()}
    )
    CommodityCurveBuildRequest.model_validate(
        {"commodity_spot_price_id": str(SPOT), "commodity_spot_price": _spot_body()}
    )
    with pytest.raises(ValidationError, match="not both"):
        CommodityCurveBuildRequest.model_validate(
            {"commodity_spot_price_id": str(SPOT), "commodity_curve_id": str(CURVE)}
        )
    with pytest.raises(ValidationError, match="not both"):
        CommodityCurveBuildRequest.model_validate({})


def test_a_point_to_build_has_no_price_key() -> None:
    spot = SpotPriceCreate.model_validate(_spot_body())
    assert spot.model_dump()["points"][1] == {"date": "2026-12-31"}
    assert spot.model_dump(mode="json")["points"][0] == {"date": "2026-11-30", "price": 60.0}


def test_entity_bodies_with_basis_and_spot_quotes_are_json_serialisable() -> None:
    curve = CommodityCurveCreate.model_validate(_basis_curve_body()).model_dump()
    spot = SpotPriceCreate.model_validate(_spot_body()).model_dump()
    # The JSONB columns are written with json.dumps (data/repository.py).
    json.dumps({k: curve[k] for k in ("contract", "average_quotes", "basis")})
    json.dumps({k: spot[k] for k in ("points", "fixings", "pricing_holidays", "average_quotes")})


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


def test_build_stored_spot(client_factory: Any) -> None:  # noqa: F811
    engine = _FakeEngineClient(
        {
            EngineRpc.BUILD_COMMODITY_CURVES: _build_answer(
                [{"spot": BUILT_SPOT, "report": SPOT_REPORT}]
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
    assert out["commodity_spot_price_id"] == str(SPOT)
    assert "contract" not in out
    assert [p["price"] for p in out["spot"]["points"]] == [60.0, 60.4, 60.8]
    assert [p["source"] for p in out["report"]["points"]] == ["Quoted", "Solved", "Solved"]
    sent = decode("BuildCommodityCurvesRequest", engine.calls[0][1])
    entry = sent["curves"][0]
    assert "contract" not in entry
    assert entry["spot"]["points"][1] == {"date": "2026-12-31"}
    assert len(entry["average_quotes"]) == 2
    assert sent["include_details"] is True


def test_build_inline_spot_with_nearby_is_a_typed_422(client_factory: Any) -> None:  # noqa: F811
    tc = client_factory(_FakeEngineClient({}), handler=_handler())
    body = _spot_body()
    body["average_quotes"][0]["roll_days_before_expiry"] = 0
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_spot_price": body}, headers=H)
    assert resp.status_code == 422
    detail = resp.json()["details"][0]
    assert detail["type"] == SPOT_FIELD_FORBIDDEN
    assert detail["ctx"]["path"] == "average_quotes[0].roll_days_before_expiry"


def test_build_stored_basis_curve_builds_its_base_first(client_factory: Any) -> None:  # noqa: F811
    answer = _build_answer(
        [
            {"contract": BASE_CONTRACT, "report": BASE_REPORT},
            {"contract": BUILT_BASIS, "report": BASIS_REPORT},
        ]
    )
    engine = _FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: answer})
    tc = client_factory(engine, handler=_handler())
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 200, resp.text
    out = resp.json()
    assert out["contract"]["id"] == "SYN_BAS"
    assert out["report"]["months"][0]["base_price"] == 60.0
    assert out["report"]["months"][0]["basis"] == 0.8
    assert out["report"]["months"][0]["source"] == "Basis"
    assert [b["contract_id"] for b in out["bases"]] == ["SYN_CL"]
    assert out["bases"][0]["commodity_curve_id"] == str(BASE)
    sent = decode("BuildCommodityCurvesRequest", engine.calls[0][1])
    assert [c["contract"]["id"] for c in sent["curves"]] == ["SYN_CL", "SYN_BAS"]
    assert "basis" not in sent["curves"][0]
    assert sent["curves"][1]["basis"]["base"] == "SYN_CL"
    assert len(engine.calls) == 1


def test_build_inline_basis_with_inline_base(client_factory: Any) -> None:  # noqa: F811
    answer = _build_answer(
        [
            {"contract": BASE_CONTRACT, "report": BASE_REPORT},
            {"contract": BUILT_BASIS, "report": BASIS_REPORT},
        ]
    )
    engine = _FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: answer})
    tc = client_factory(engine, handler=_handler())
    body = _basis_curve_body(
        basis={**BASIS, "base_commodity_curve_id": None, "base_contract_id": "SYN_CL"}
    )
    base = {"name": "base", "currency": "USD", "as_of_date": AS_OF, "contract": BASE_CONTRACT}
    resp = tc.post(
        "/v1/commodity-curves/build",
        json={"commodity_curve": body, "commodity_curves": [base]},
        headers=H,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["bases"][0]["name"] == "base"


def test_build_basis_refused_names_the_cycle(client_factory: Any) -> None:  # noqa: F811
    sentence = "curves[0].basis.base: the bases form a cycle: curves[0] -> curves[1] -> curves[0]"
    error = EngineRpcError(
        "engine RPC failed",
        code="INVALID_ARGUMENT",
        details=sentence,
        trailers={
            "quantra-error-details-bin": (
                '{"reason": "BasisCycle", "curve": 0, "path": "curves[0].basis.base", '
                '"base_curve": 1, "cycle": [0, 1]}'
            )
        },
    )
    base_row = _row(
        _basis_curve_body(
            name="other basis", basis={**BASIS, "base_commodity_curve_id": str(CURVE)}
        ),
        BASE,
    )
    base_row["contract"] = {**BASIS_CONTRACT, "id": "SYN_OTHER"}
    tc = client_factory(
        _FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: error}),
        handler=_handler(base_curve=base_row),
    )
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "commodity_curve_build_refused"
    detail = body["details"][0]
    assert detail["reason"] == "BasisCycle"
    assert detail["field"] == "basis.base_commodity_curve_id"
    assert detail["commodity_curve"] == "other basis"
    assert detail["commodity_curve_role"] == "base"
    # The engine's request positions become curves.
    assert detail["cycle"] == [
        {"name": "other basis", "id": str(BASE)},
        {"name": "SYN_BAS basis", "id": str(CURVE)},
    ]
    assert detail["cycle_positions"] == [0, 1]
    assert detail["base_commodity_curve"] == str(CURVE)
    assert detail["base_curve_name"] == "SYN_BAS basis"


def test_build_basis_with_a_missing_base_is_a_404_naming_the_field(client_factory: Any) -> None:  # noqa: F811
    tc = client_factory(_FakeEngineClient({}), handler=_handler(base_curve=_NO_ROW))
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 404
    detail = resp.json()["details"][0]
    assert resp.json()["code"] == "commodity_curve_not_found"
    assert detail["field"] == "basis.base_commodity_curve_id"


def test_build_basis_base_in_another_currency(client_factory: Any) -> None:  # noqa: F811
    base = _curve_row(id=str(BASE), name="EUR base", currency="EUR", contract=BASE_CONTRACT)
    tc = client_factory(_FakeEngineClient({}), handler=_handler(base_curve=base))
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 422
    assert resp.json()["code"] == "commodity_currency_mismatch"
    detail = resp.json()["details"][0]
    assert detail["field"] == "basis.base_commodity_curve_id"
    assert detail["base_commodity_curve"] == str(BASE)
    assert detail["base_curve_name"] == "EUR base"


def test_build_basis_base_dated_another_day(client_factory: Any) -> None:  # noqa: F811
    base = _curve_row(
        id=str(BASE), name="old base", as_of_date=date(2026, 11, 12), contract=BASE_CONTRACT
    )
    tc = client_factory(_FakeEngineClient({}), handler=_handler(base_curve=base))
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 422
    assert resp.json()["code"] == "pricing_as_of_mismatch"


def test_price_swap_on_a_basis_curve_builds_base_and_basis(client_factory: Any) -> None:  # noqa: F811
    engine = _FakeEngineClient(
        {
            EngineRpc.PRICE_COMMODITY_SWAP: _swap_answer(
                [_summary("SYN_CL"), _summary("SYN_BAS", 2.0)]
            )
        }
    )
    tc = client_factory(engine, handler=_handler())
    resp = tc.post(
        "/v1/price/swap/commodity", json={"commodity_swap_id": str(SWAP), "as_of": AS_OF}, headers=H
    )
    assert resp.status_code == 200, resp.text
    out = resp.json()
    assert [(c["contract_id"], c["role"]) for c in out["commodity_curves"]] == [
        ("SYN_CL", "base"),
        ("SYN_BAS", "leg"),
    ]
    assert out["commodity_curves"][1]["base_contract_id"] == "SYN_CL"
    assert out["commodity_curves"][1]["report"]["max_sensitivity"] == 2.0
    assert [(b["id"], b["role"]) for b in out["curve_builds"]] == [
        ("SYN_CL", "base"),
        ("SYN_BAS", "leg"),
    ]
    (sent_call,) = engine.calls
    sent = decode("PriceCommoditySwapRequest", sent_call[1])
    builds = sent["pricing"]["commodity"]["curve_builds"]
    assert [b["contract"]["id"] for b in builds] == ["SYN_CL", "SYN_BAS"]
    assert builds[1]["basis"]["base"] == "SYN_CL"
    assert sent["swaps"][0]["commodity_swap"]["leg2"]["price"]["contract_id"] == "SYN_BAS"


def test_price_swap_on_a_spot_to_build(client_factory: Any) -> None:  # noqa: F811
    engine = _FakeEngineClient({EngineRpc.PRICE_COMMODITY_SWAP: _swap_answer([_summary("x")])})
    leg2 = _leg("CommodityFixedPrice", "Receive")
    leg2["price_type"] = "SpotFloatingPrice"
    leg2["price"] = {"spot_price_id": str(SPOT), "spread": 0.0}
    tc = client_factory(engine, handler=_handler(swap_leg2=leg2))
    resp = tc.post(
        "/v1/price/swap/commodity", json={"commodity_swap_id": str(SWAP), "as_of": AS_OF}, headers=H
    )
    assert resp.status_code == 200, resp.text
    out = resp.json()
    assert out["commodity_curves"] == []
    spot = out["spot_prices"][0]
    assert spot["report"]["status"] == "Unique"
    assert out["curve_builds"][0]["kind"] == "spot_price"
    (sent_call,) = engine.calls
    sent = decode("PriceCommoditySwapRequest", sent_call[1])
    assert "spot_prices" not in sent["pricing"]["commodity"]
    (build,) = sent["pricing"]["commodity"]["curve_builds"]
    assert "spot" in build


def test_contract_report_still_validates() -> None:
    assert CommodityCurveReport.model_validate(REPORT).points == []
    assert CONTRACT["id"] == "SYN_CL"


def test_spot_entity_response_omits_a_missing_price(client_factory: Any) -> None:  # noqa: F811
    tc = client_factory(_FakeEngineClient({}), handler=_handler())
    resp = tc.get(f"/v1/commodity-spot-prices/{SPOT}", headers=H)
    assert resp.status_code == 200, resp.text
    assert resp.json()["points"][1] == {"date": "2026-12-31"}


def _cycle_rows() -> tuple[dict[str, Any], dict[str, Any]]:
    """Stored A (CURVE, basis to B) and stored B (BASE, basis to A)."""
    a = _row(_basis_curve_body(name="A"), CURVE)
    b = _row(
        _basis_curve_body(name="B", basis={**BASIS, "base_commodity_curve_id": str(CURVE)}),
        BASE,
    )
    b["contract"] = {**BASIS_CONTRACT, "id": "SYN_B"}
    return a, b


def _cycle_error() -> EngineRpcError:
    return EngineRpcError(
        "engine RPC failed",
        code="INVALID_ARGUMENT",
        details="curves[0].basis.base: the bases form a cycle: curves[0] -> curves[1] -> curves[0]",
        trailers={
            "quantra-error-details-bin": (
                '{"reason": "BasisCycle", "curve": 0, "path": "curves[0].basis.base", '
                '"base_curve": 1, "cycle": [0, 1]}'
            )
        },
    )


@pytest.mark.parametrize("with_id", [True, False])
def test_edited_stored_curve_in_a_cycle_is_one_entry_per_contract(
    client_factory: Any,  # noqa: F811
    with_id: bool,
) -> None:
    a_row, b_row = _cycle_rows()
    engine = _FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: _cycle_error()})
    tc = client_factory(engine, handler=_handler(basis_curve=None, base_curve=b_row))
    edited = _basis_curve_body(name="A edited")
    edited["basis"]["quotes"][0]["value"] = 0.9
    body: dict[str, Any] = {"commodity_curve": edited}
    if with_id:
        body["commodity_curve_id"] = str(CURVE)
    resp = tc.post("/v1/commodity-curves/build", json=body, headers=H)
    assert resp.status_code == 422, resp.text
    assert resp.json()["details"][0]["reason"] == "BasisCycle"
    sent = decode("BuildCommodityCurvesRequest", engine.calls[0][1])
    # B (base) then the EDITED A: never the stored A next to it.
    assert [c["contract"]["id"] for c in sent["curves"]] == ["SYN_B", "SYN_BAS"]
    assert sent["curves"][1]["basis"]["quotes"][0]["value"] == 0.9
    assert sent["curves"][1]["basis"]["base"] == "SYN_B"
    assert sent["curves"][0]["basis"]["base"] == "SYN_BAS"
    assert a_row["name"] == "A"


def test_build_with_id_and_body_echoes_the_id(client_factory: Any) -> None:  # noqa: F811
    engine = _FakeEngineClient(
        {
            EngineRpc.BUILD_COMMODITY_CURVES: _build_answer(
                [{"spot": BUILT_SPOT, "report": SPOT_REPORT}]
            )
        }
    )
    tc = client_factory(engine, handler=_handler())
    resp = tc.post(
        "/v1/commodity-curves/build",
        json={
            "commodity_spot_price_id": str(SPOT),
            "commodity_spot_price": _spot_body(rule="Flat"),
        },
        headers=H,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["commodity_spot_price_id"] == str(SPOT)
    assert decode("BuildCommodityCurvesRequest", engine.calls[0][1])["curves"][0]["rule"] == "Flat"
