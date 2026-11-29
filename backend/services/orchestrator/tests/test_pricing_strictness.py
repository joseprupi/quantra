"""Strict reading of market objects and the shared pricing rules.

Covers the readers every ``translate_*`` uses (unknown names, numeric strings,
string booleans and tenor units are typed 422s, never defaults), the as-of
anchoring rule, curve roles, duplicate curve ids, helper dependencies, index
identity and fixings, and the shared snapshot parser.
"""

from __future__ import annotations

import uuid
from datetime import date
from typing import Any

import pytest

from quantra_common.engine_client._generated.quantra.enums.TimeUnit import TimeUnit
from quantra_orchestrator.pricing._curve_roles import assign_rate_roles, normalise_role
from quantra_orchestrator.pricing._readers import PeriodError, parse_period
from quantra_orchestrator.pricing._snapshots import pins_from_content
from quantra_orchestrator.pricing._translator import (
    AsOfMismatchError,
    CurveRole,
    CurveTranslationError,
    ModelTranslationError,
    ResolvedMarketData,
    build_pricing_from_resolved,
    translate_curve,
    translate_index,
    translate_model,
)
from quantra_orchestrator.pricing.swap_ir.models import ResolvedCurve, ResolvedIndex
from quantra_orchestrator.pricing.swaption.models import ResolvedSwaptionModel

AS_OF = "2026-05-13"


def _deposit(**overrides: object) -> dict[str, Any]:
    point: dict[str, Any] = {
        "tenor": {"n": 6, "unit": "Months"},
        "fixing_days": 2,
        "calendar": "TARGET",
        "day_counter": "Actual360",
        "rate": 0.03,
    }
    point.update(overrides)
    return {"point_type": "DepositHelper", "point": point}


def _swap_point(**overrides: object) -> dict[str, Any]:
    point: dict[str, Any] = {
        "tenor": "5Y",
        "calendar": "TARGET",
        "sw_fixed_leg_frequency": "Annual",
        "sw_fixed_leg_day_counter": "Thirty360",
        "float_index": {"id": "EURIBOR_6M"},
        "rate": 0.03,
    }
    point.update(overrides)
    return {"point_type": "SwapHelper", "point": point}


def _curve(
    name: str = "EUR-6M", points: list[dict[str, Any]] | None = None, **kw: Any
) -> ResolvedCurve:
    return ResolvedCurve(
        id=None,
        name=name,
        currency="EUR",
        day_counter="Actual365Fixed",
        points=points if points is not None else [_deposit()],
        **kw,
    )


def _translate(curve: ResolvedCurve) -> Any:
    return translate_curve(curve, {}, default_reference_date=AS_OF, missing_quotes=[])


# ---------------------------------------------------------------------------
# Periods
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("6M", (6, TimeUnit.Months)),
        ("18m", (18, TimeUnit.Months)),
        ("5Y", (5, TimeUnit.Years)),
        ({"n": 6, "unit": "M"}, (6, TimeUnit.Months)),
        ({"n": 6, "unit": "months"}, (6, TimeUnit.Months)),
        ({"n": 2, "unit": "Weeks"}, (2, TimeUnit.Weeks)),
    ],
)
def test_parse_period_accepts_the_documented_spellings(raw: object, expected: object) -> None:
    assert parse_period(raw) == expected


@pytest.mark.parametrize(
    "raw", ["6", "6Mo", {"n": "6", "unit": "Months"}, {"n": 6}, {"n": 6, "unit": "Mo"}, 6]
)
def test_parse_period_rejects_anything_else(raw: object) -> None:
    with pytest.raises(PeriodError):
        parse_period(raw)


def test_deposit_tenor_in_months_is_months_not_years() -> None:
    """``{"n": 6, "unit": "M"}`` used to become 6 years."""

    ts = _translate(_curve(points=[_deposit(tenor={"n": 6, "unit": "M"})]))
    tenor = ts.points[0].point.tenor
    assert (tenor.n, tenor.unit) == (6, TimeUnit.Months)


# ---------------------------------------------------------------------------
# Strict convention fields
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("override", "field"),
    [
        ({"day_counter": "A360"}, "day_counter"),
        ({"fixing_days": "0"}, "fixing_days"),
        ({"calendar": "UK"}, "calendar"),
        ({"business_day_convention": 2}, "business_day_convention"),
    ],
)
def test_curve_point_bad_convention_is_a_422(override: dict[str, Any], field: str) -> None:
    with pytest.raises(CurveTranslationError) as excinfo:
        _translate(_curve(points=[_deposit(**override)]))
    detail = (excinfo.value.details or [{}])[0]
    assert detail["field"] == field
    assert detail["point_index"] == 0
    assert detail["curve"] == "EUR-6M"


@pytest.mark.parametrize("missing", ["fixing_days", "calendar", "day_counter"])
def test_deposit_market_conventions_are_required(missing: str) -> None:
    point = _deposit()
    del point["point"][missing]
    with pytest.raises(CurveTranslationError) as excinfo:
        _translate(_curve(points=[point]))
    assert (excinfo.value.details or [{}])[0]["missing_field"] == missing


def test_curve_level_fields_are_strict() -> None:
    for body in ({"interpolator": "Cubic"}, {"bootstrap_trait": "ZeroYield"}):
        with pytest.raises(CurveTranslationError):
            _translate(_curve(body=body))


def test_swap_helper_without_index_reference_is_a_422() -> None:
    point = _swap_point()
    del point["point"]["float_index"]
    with pytest.raises(CurveTranslationError) as excinfo:
        _translate(_curve(points=[point]))
    assert (excinfo.value.details or [{}])[0]["field"] == "float_index"


def test_string_booleans_are_rejected() -> None:
    bond = {
        "point_type": "BondHelper",
        "point": {
            "price": 100.0,
            "settlement_days": 2,
            "coupon_rate": 0.04,
            "day_counter": "Thirty360",
            "issue_date": "2024-01-15",
            "schedule": {
                "effective_date": "2024-01-15",
                "termination_date": "2029-01-15",
                "calendar": "TARGET",
                "frequency": "Annual",
                "end_of_month": "false",
            },
        },
    }
    with pytest.raises(CurveTranslationError) as excinfo:
        _translate(_curve(points=[bond]))
    assert (excinfo.value.details or [{}])[0]["field"] == "end_of_month"


# ---------------------------------------------------------------------------
# as_of anchoring
# ---------------------------------------------------------------------------


def test_helper_curve_is_anchored_at_as_of_not_its_stored_date() -> None:
    ts = _translate(_curve(reference_date=date(2026, 4, 1)))
    assert ts.referenceDate == AS_OF


def test_dated_value_curve_on_another_date_is_rejected() -> None:
    points = [
        {
            "point_type": "DiscountFactorPoint",
            "point": {"date": "2026-04-01", "discount_factor": 1.0},
        },
        {
            "point_type": "DiscountFactorPoint",
            "point": {"date": "2031-04-01", "discount_factor": 0.85},
        },
    ]
    curve = _curve(
        points=points,
        reference_date=date(2026, 4, 1),
        body={"bootstrap_trait": "InterpolatedDiscount"},
    )
    with pytest.raises(AsOfMismatchError) as excinfo:
        _translate(curve)
    detail = (excinfo.value.details or [{}])[0]
    assert (detail["reference_date"], detail["as_of"]) == ("2026-04-01", AS_OF)


# ---------------------------------------------------------------------------
# Index identity, kinds and fixings
# ---------------------------------------------------------------------------


def _index(**body: Any) -> ResolvedIndex:
    base: dict[str, Any] = {
        "id": "EURIBOR_6M",
        "tenor": {"n": 6, "unit": "Months"},
        "fixing_days": 2,
    }
    base.update(body)
    return ResolvedIndex(
        id=None,
        name="Euribor",
        kind="Ibor",
        currency="EUR",
        calendar="TARGET",
        day_counter="Actual360",
        body=base,
    )


def test_inline_index_registers_under_its_market_id_and_helpers_share_it() -> None:
    """A helper referencing EURIBOR_6M bootstraps on the trade's own definition."""

    index = _index(fixingDays=0, businessDayConvention="Following")
    del index.body["fixing_days"]
    resolved = ResolvedMarketData(
        as_of=AS_OF, curves=(_curve(points=[_swap_point()]),), quotes=(), index=index
    )
    pricing = build_pricing_from_resolved(resolved)
    by_id = {str(idx.id): idx for idx in pricing.rates.indices}
    assert list(by_id) == ["EURIBOR_6M"]
    assert by_id["EURIBOR_6M"].fixingDays == 0  # camelCase body key honoured


def test_index_fixings_reach_the_engine() -> None:
    idx = translate_index(_index(fixings=[{"date": "2026-05-11", "value": 0.0312}]))
    assert [(f.date, f.value) for f in idx.fixings] == [("2026-05-11", 0.0312)]


@pytest.mark.parametrize(
    "fixings",
    [[{"date": "11/05/2026", "value": 0.03}], [{"date": "2026-05-11", "value": "0.03"}], "x"],
)
def test_malformed_index_fixings_are_rejected(fixings: object) -> None:
    with pytest.raises(CurveTranslationError):
        translate_index(_index(fixings=fixings))


def test_index_type_key_and_lower_case_kind_are_read() -> None:
    overnight = _index(type="Overnight", tenor={"n": 1, "unit": "Days"})
    overnight = overnight.model_copy(update={"kind": "OVERNIGHT"})
    assert translate_index(overnight).indexType == 1  # IndexType.Overnight


def test_contradicting_index_kinds_are_rejected() -> None:
    with pytest.raises(CurveTranslationError):
        translate_index(_index(type="Overnight"))


# ---------------------------------------------------------------------------
# Curves: duplicates, helper dependencies, roles
# ---------------------------------------------------------------------------


def test_two_different_curves_with_one_name_are_rejected() -> None:
    a = _curve(name="same", points=[_deposit(rate=0.03)])
    b = _curve(name="same", points=[_deposit(rate=0.04)])
    with pytest.raises(CurveTranslationError):
        build_pricing_from_resolved(ResolvedMarketData(as_of=AS_OF, curves=(a, b), quotes=()))


def test_helper_discount_dependency_reaches_the_wire() -> None:
    estr = _curve(name="EUR-ESTR")
    fwd = _curve(name="EUR-6M", points=[_swap_point(deps={"discount_curve": {"id": "EUR-ESTR"}})])
    pricing = build_pricing_from_resolved(
        ResolvedMarketData(as_of=AS_OF, curves=(estr, fwd), quotes=())
    )
    helper = pricing.rates.curves[1].points[0].point
    assert helper.deps.discountCurve.id == "EUR-ESTR"


def test_helper_dependency_on_a_missing_curve_is_rejected() -> None:
    fwd = _curve(points=[_swap_point(deps={"discount_curve": {"id": "nowhere"}})])
    with pytest.raises(CurveTranslationError):
        build_pricing_from_resolved(ResolvedMarketData(as_of=AS_OF, curves=(fwd,), quotes=()))


def _fail(reason: str, details: list[dict[str, Any]]) -> Exception:
    return ValueError(reason)


def test_roles_follow_tags_not_list_order() -> None:
    roles = assign_rate_roles(
        ["F", "D"], [normalise_role("Forecast"), normalise_role("DISCOUNT")], fail=_fail
    )
    assert roles == {CurveRole.DISCOUNT: "D", CurveRole.FORWARDING: "F"}


def test_roles_unknown_or_mixed_tags_are_rejected() -> None:
    with pytest.raises(ValueError, match="unknown curve role"):
        normalise_role("disc")
    with pytest.raises(ValueError, match="role"):
        assign_rate_roles(["A", "B"], ["discount", None], fail=_fail)
    with pytest.raises(ValueError, match="untagged"):
        assign_rate_roles(["A", "B", "C"], [None, None, None], fail=_fail)


# ---------------------------------------------------------------------------
# Swaption model
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("kind", "payload"),
    [
        ("black", {}),
        ("HullWhiteLattice", {"hw_a": "0.1", "hw_sigma": 0.01}),
        ("HullWhiteLattice", {"param_mode": "Calibrate", "hw_a": 0.1, "hw_sigma": 0.01}),
        ("Bachelier", {"hw_a": 0.1}),
        ("HullWhiteLattice", {"hw_a": 0.1, "hw_sigma": 0.01, "steps": 50}),
    ],
)
def test_model_inputs_are_strict(kind: str, payload: dict[str, Any]) -> None:
    model = ResolvedSwaptionModel(id=uuid.uuid4(), name="m", kind=kind, payload=payload)
    with pytest.raises(ModelTranslationError):
        translate_model(model)


# ---------------------------------------------------------------------------
# Snapshots
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "content",
    [
        {"X": 0.06},
        {"X": {"value": 0.06}},
        {"quotes": [{"canonical_id": "X", "value": 0.06}]},
        {"quotes": {"X": {"value": 0.06}}},
        {"quotes": {"X": 0.06}},
    ],
)
def test_every_snapshot_shape_pins_the_value(content: dict[str, Any]) -> None:
    assert pins_from_content(content)["X"]["value"] == 0.06


def test_snapshot_booleans_are_not_values() -> None:
    assert pins_from_content({"X": True}) == {}
