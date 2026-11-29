"""Trade inputs the portal sends are honoured on the engine wire, or rejected.

The portal audit (2026-11) found product inputs the backend silently dropped:
swaption exercise / settlement, fixed-bond frequency / day count / yield block,
CDS schedule conventions, IR-swap spread / day counts / calendars, the equity
multiplier. Each is now either encoded on the engine wire or refused with the
typed 422 ``invalid_trade_field``; an unknown enum name never falls back to a
default silently.

Backward compatibility is pinned by goldens: a body WITHOUT the new keys must
encode byte-for-byte what ``main`` (5d87bb0) encoded. The bonds / CDS / equity
goldens below were captured from ``main`` with the fixed ids used here; the
swap_ir / swaption goldens live in their own suites and still pass. A body
that states every default explicitly must encode the same bytes too.
"""

from __future__ import annotations

import uuid
from typing import Any

import pytest

from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import (
    BusinessDayConvention,
)
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.Compounding import Compounding
from quantra_common.engine_client._generated.quantra.enums.DateGenerationRule import (
    DateGenerationRule,
)
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.ExerciseType import ExerciseType
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.enums.ProtectionSide import (
    ProtectionSide,
)
from quantra_common.engine_client._generated.quantra.enums.SettlementMethod import (
    SettlementMethod,
)
from quantra_common.engine_client._generated.quantra.enums.SettlementType import (
    SettlementType,
)
from quantra_common.engine_client._generated.quantra.PriceCDSRequest import PriceCDSRequestT
from quantra_common.engine_client._generated.quantra.PriceEquityOptionRequest import (
    PriceEquityOptionRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceFixedRateBondRequest import (
    PriceFixedRateBondRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceFloatingRateBondRequest import (
    PriceFloatingRateBondRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceOisSwapRequest import (
    PriceOisSwapRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceSwaptionRequest import (
    PriceSwaptionRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceVanillaSwapRequest import (
    PriceVanillaSwapRequestT,
)
from quantra_orchestrator.pricing._trade_fields import (
    INVALID_TRADE_FIELD_CODE,
    InvalidTradeFieldError,
    enum_member_names,
    read_bool,
    read_date_list,
    read_enum,
    read_float,
    read_object,
)
from quantra_orchestrator.pricing.bonds.engine_io import (
    build_fixed_bond_request,
    build_floating_bond_request,
)
from quantra_orchestrator.pricing.bonds.errors import BondMissingTradeFieldsError
from quantra_orchestrator.pricing.bonds.models import FloatingBondTrade
from quantra_orchestrator.pricing.cds.engine_io import build_cds_request
from quantra_orchestrator.pricing.equity_options.engine_io import build_equity_option_request
from quantra_orchestrator.pricing.equity_options.errors import (
    EquityOptionMissingTradeFieldsError,
)
from quantra_orchestrator.pricing.swap_ir.engine_io import build_swap_ir_request
from quantra_orchestrator.pricing.swap_ir.models import IrSwapTrade
from quantra_orchestrator.pricing.swaption.engine_io import build_swaption_request
from quantra_orchestrator.pricing.swaption.errors import SwaptionMissingTradeFieldsError
from quantra_orchestrator.pricing.swaption.models import SwaptionTrade

from . import test_bonds_engine_io as tb
from . import test_cds_engine_io as tc
from . import test_equity_options_engine_io as te
from . import test_overnight_float_leg as to
from . import test_swap_ir_engine_io as ts
from . import test_swaption_engine_io as tw

_D = uuid.UUID("11111111-1111-1111-1111-111111111111")
_P = uuid.UUID("22222222-2222-2222-2222-222222222222")
_I = uuid.UUID("33333333-3333-3333-3333-333333333333")
_C = uuid.UUID("44444444-4444-4444-4444-444444444444")
_V = uuid.UUID("55555555-5555-5555-5555-555555555555")
_DV = uuid.UUID("66666666-6666-6666-6666-666666666666")


# Engine 0.16.11 bindings: the Constant vol's force-emitted (no effect on a
# constant vol) ``surface_interpolator`` default moved Bilinear ->
# CubicStrikeLinearTime; every other byte is main's (5d87bb0).


def _with[T](trade: T, attr: str, body: dict[str, object]) -> T:
    """The test-suite trade with ``body`` merged into its trade body."""

    getattr(trade, attr).update(body)
    return trade


# ---------------------------------------------------------------------------
# Shared readers
# ---------------------------------------------------------------------------


def _invalid(exc_info: pytest.ExceptionInfo[InvalidTradeFieldError]) -> dict[str, Any]:
    exc = exc_info.value
    assert exc.status_code == 422
    assert exc.code == INVALID_TRADE_FIELD_CODE
    assert len(exc.details) == 1
    return exc.details[0]


def test_read_enum_absent_valid_and_unknown() -> None:
    assert read_enum({}, "frequency", Frequency, Frequency.Annual, product="p") == Frequency.Annual
    assert (
        read_enum({"frequency": "Semiannual"}, "frequency", Frequency, 0, product="p")
        == Frequency.Semiannual
    )
    with pytest.raises(InvalidTradeFieldError) as exc_info:
        read_enum({"frequency": "SemiAnnual"}, "frequency", Frequency, 0, product="p", path="leg.")
    detail = _invalid(exc_info)
    assert detail["field"] == "leg.frequency"
    assert detail["value"] == "SemiAnnual"
    assert detail["allowed"] == enum_member_names(Frequency)
    assert detail["allowed"][0] == "Annual"  # value order


@pytest.mark.parametrize("value", [11, True, 1.0, ["Annual"]])
def test_read_enum_rejects_non_names(value: object) -> None:
    """Integers are never accepted: the generated enums are alphabetical."""

    with pytest.raises(InvalidTradeFieldError):
        read_enum({"f": value}, "f", Frequency, 0, product="p")


def test_read_enum_allowed_subset() -> None:
    with pytest.raises(InvalidTradeFieldError) as exc_info:
        read_enum(
            {"m": "ParYieldCurve"},
            "m",
            SettlementMethod,
            0,
            product="p",
            allowed=("PhysicalOTC", "PhysicalCleared"),
        )
    assert _invalid(exc_info)["allowed"] == ["PhysicalOTC", "PhysicalCleared"]


def test_read_scalar_readers() -> None:
    assert read_float({}, "x", 1.5, product="p") == 1.5
    assert read_float({"x": 2}, "x", 1.5, product="p") == 2.0
    for bad in ("2", True):
        with pytest.raises(InvalidTradeFieldError):
            read_float({"x": bad}, "x", 0.0, product="p")
    assert read_bool({}, "b", True, product="p") is True
    assert read_bool({"b": False}, "b", True, product="p") is False
    with pytest.raises(InvalidTradeFieldError):
        read_bool({"b": "false"}, "b", True, product="p")
    assert read_object({}, "o", product="p") == {}
    with pytest.raises(InvalidTradeFieldError):
        read_object({"o": "x"}, "o", product="p")
    assert read_date_list({}, "d", product="p") is None
    assert read_date_list({"d": ["2026-01-01"]}, "d", product="p") == ["2026-01-01"]
    with pytest.raises(InvalidTradeFieldError):
        read_date_list({"d": "2026-01-01"}, "d", product="p")


# ---------------------------------------------------------------------------
# Fixed-rate bond
# ---------------------------------------------------------------------------


def _fixed_bytes(**body: object) -> bytes:
    return build_fixed_bond_request(
        [_with(tb._fixed_trade(), "bond", body)],
        resolved=tb._fixed_resolved(discount=tb._resolved_curve(_D)),
    )


def _fixed_wire(**body: object) -> Any:
    return PriceFixedRateBondRequestT.InitFromPackedBuf(_fixed_bytes(**body), 0).bonds[0]


@pytest.mark.parametrize("missing", ["frequency", "calendar", "accrual_day_counter"])
def test_fixed_bond_market_conventions_are_required(missing: str) -> None:
    """No market-independent bond convention exists: absent = 422."""

    with pytest.raises(InvalidTradeFieldError) as exc_info:
        _fixed_bytes(**{missing: None})
    assert _invalid(exc_info)["field"] == missing


def test_fixed_bond_yield_block_defaults_to_the_bond_basis() -> None:
    """Without ``yield`` the yield / duration block uses the bond's own accrual and frequency."""

    wire = _fixed_wire(
        frequency="Semiannual", accrual_day_counter="ActualActualBond", **{"yield": None}
    )
    assert wire.yield_.dayCounter == DayCounter.ActualActualBond
    assert wire.yield_.frequency == Frequency.Semiannual
    assert wire.yield_.compounding == Compounding.Compounded


def test_fixed_bond_explicit_defaults_are_byte_identical() -> None:
    raw = _fixed_bytes(
        frequency="Annual",
        calendar="TARGET",
        convention="Unadjusted",
        termination_date_convention="Unadjusted",
        date_generation_rule="Backward",
        end_of_month=False,
        accrual_day_counter="ActualActual",
        payment_convention="Unadjusted",
        **{
            "yield": {
                "day_counter": "Actual360",
                "compounding": "Compounded",
                "frequency": "Annual",
            }
        },
    )
    assert raw.hex() == _fixed_bytes().hex()


def test_fixed_bond_conventions_reach_the_wire() -> None:
    price = _fixed_wire(
        frequency="Semiannual",
        calendar="UnitedStates",
        convention="ModifiedFollowing",
        termination_date_convention="Following",
        date_generation_rule="Forward",
        end_of_month=True,
        accrual_day_counter="ActualActualBond",
        payment_convention="Following",
        **{
            "yield": {
                "day_counter": "ActualActualBond",
                "compounding": "Compounded",
                "frequency": "Semiannual",
            }
        },
    )
    bond = price.fixedRateBond
    assert bond.schedule.frequency == Frequency.Semiannual
    assert bond.schedule.calendar == Calendar.UnitedStates
    assert bond.schedule.convention == BusinessDayConvention.ModifiedFollowing
    assert bond.schedule.terminationDateConvention == BusinessDayConvention.Following
    assert bond.schedule.dateGenerationRule == DateGenerationRule.Forward
    assert bond.schedule.endOfMonth is True
    assert bond.accrualDayCounter == DayCounter.ActualActualBond
    assert bond.paymentConvention == BusinessDayConvention.Following
    assert price.yield_.dayCounter == DayCounter.ActualActualBond
    assert price.yield_.compounding == Compounding.Compounded
    assert price.yield_.frequency == Frequency.Semiannual


@pytest.mark.parametrize(
    ("body", "field"),
    [
        ({"frequency": "semiannual"}, "frequency"),
        ({"accrual_day_counter": "ACT/ACT"}, "accrual_day_counter"),
        ({"yield": {"compounding": "Annual"}}, "yield.compounding"),
        # The engine always reports a Macaulay duration, which QuantLib only
        # computes on a compounded yield: Continuous would abort the price.
        ({"yield": {"compounding": "Continuous"}}, "yield.compounding"),
        ({"yield": "Compounded"}, "yield"),
        ({"end_of_month": "no"}, "end_of_month"),
    ],
)
def test_fixed_bond_bad_convention_is_invalid_trade_field(
    body: dict[str, object], field: str
) -> None:
    with pytest.raises(InvalidTradeFieldError) as exc_info:
        _fixed_bytes(**body)
    detail = _invalid(exc_info)
    assert detail["product"] == "bonds_fixed"
    assert detail["field"] == field


# ---------------------------------------------------------------------------
# Floating-rate bond
# ---------------------------------------------------------------------------


def _floating_bytes(**body: object) -> bytes:
    return build_floating_bond_request(
        [_with(tb._floating_trade(), "bond", body)],
        resolved=tb._floating_resolved(
            discount=tb._resolved_curve(_D),
            projection=tb._resolved_curve(
                _P, name="USD-PROJ", points=[tb._deposit_point(quote_id="USD.IRS.3M")]
            ),
            index=tb._resolved_index(_I),
        ),
    )


def test_floating_bond_explicit_defaults_are_byte_identical() -> None:
    raw = _floating_bytes(
        frequency="Quarterly",
        calendar="TARGET",
        convention="ModifiedFollowing",
        termination_date_convention="ModifiedFollowing",
        date_generation_rule="Forward",
        end_of_month=False,
        accrual_day_counter="Actual360",
        payment_convention="ModifiedFollowing",
    )
    assert raw.hex() == _floating_bytes().hex()


def test_floating_bond_conventions_reach_the_wire() -> None:
    raw = _floating_bytes(
        frequency="Semiannual", calendar="UnitedStates", accrual_day_counter="Actual365Fixed"
    )
    bond = PriceFloatingRateBondRequestT.InitFromPackedBuf(raw, 0).bonds[0].floatingRateBond
    assert bond.schedule.frequency == Frequency.Semiannual
    assert bond.schedule.calendar == Calendar.UnitedStates
    assert bond.accrualDayCounter == DayCounter.Actual365Fixed


def test_floating_bond_spread_is_required() -> None:
    body = {
        "face_amount": 100.0,
        "issue_date": "2025-01-17",
        "effective_date": "2025-01-17",
        "termination_date": "2030-01-17",
    }
    trade = FloatingBondTrade(bond_id=None, name="t", bond=body)
    with pytest.raises(BondMissingTradeFieldsError) as exc_info:
        build_floating_bond_request([trade], resolved=tb._floating_resolved())
    assert [d["field"] for d in exc_info.value.details or []] == ["spread"]


# ---------------------------------------------------------------------------
# CDS
# ---------------------------------------------------------------------------


def _cds_bytes(**body: object) -> bytes:
    return build_cds_request(
        [_with(tc._cds_trade(), "cds", body)],
        {"as_of": "2026-05-13"},
        resolved=tc._resolved(discount=tc._resolved_discount(_D), credit=tc._resolved_credit(_C)),
    )


_CDS_DATES = {"effective_date": "2025-01-15", "termination_date": "2030-01-15"}


def test_cds_side_and_calendar_are_required() -> None:
    """A missing side used to price protection bought; the calendar is market-specific."""

    with pytest.raises(InvalidTradeFieldError) as exc_info:
        _cds_bytes(side=None)
    assert _invalid(exc_info)["field"] == "side"
    with pytest.raises(InvalidTradeFieldError) as exc_info:
        _cds_bytes(schedule=dict(_CDS_DATES))
    assert _invalid(exc_info)["field"] == "schedule.calendar"


def test_cds_explicit_defaults_are_byte_identical() -> None:
    raw = _cds_bytes(
        side="Buyer",
        day_counter="Actual360",
        business_day_convention="Following",
        last_period_day_counter="Actual360",
        settles_accrual=True,
        pays_at_default_time=True,
        rebates_accrual=True,
        schedule={
            **_CDS_DATES,
            "calendar": "TARGET",
            "frequency": "Quarterly",
            "convention": "Following",
            "termination_date_convention": "Unadjusted",
            "date_generation_rule": "TwentiethIMM",
            "end_of_month": False,
        },
    )
    assert raw.hex() == _cds_bytes().hex()


def test_cds_schedule_conventions_reach_the_wire() -> None:
    raw = _cds_bytes(
        side="Seller",
        schedule={
            **_CDS_DATES,
            "calendar": "UnitedStates",
            "frequency": "Semiannual",
            "convention": "ModifiedFollowing",
            "termination_date_convention": "Following",
            "date_generation_rule": "CDS",
            "end_of_month": True,
        },
    )
    cds = PriceCDSRequestT.InitFromPackedBuf(raw, 0).cdsList[0].cds
    assert cds.side == ProtectionSide.Seller
    assert cds.schedule.calendar == Calendar.UnitedStates
    assert cds.schedule.frequency == Frequency.Semiannual
    assert cds.schedule.convention == BusinessDayConvention.ModifiedFollowing
    assert cds.schedule.terminationDateConvention == BusinessDayConvention.Following
    assert cds.schedule.dateGenerationRule == DateGenerationRule.CDS
    assert cds.schedule.endOfMonth is True


@pytest.mark.parametrize(
    ("body", "field"),
    [
        ({"side": "buyer"}, "side"),
        ({"day_counter": "Act360"}, "day_counter"),
        (
            {"schedule": {**_CDS_DATES, "calendar": "TARGET", "frequency": "Quaterly"}},
            "schedule.frequency",
        ),
        ({"schedule": {**_CDS_DATES, "calendar": "NYC"}}, "schedule.calendar"),
    ],
)
def test_cds_bad_field_is_invalid_trade_field(body: dict[str, object], field: str) -> None:
    with pytest.raises(InvalidTradeFieldError) as exc_info:
        _cds_bytes(**body)
    assert _invalid(exc_info)["field"] == field


# ---------------------------------------------------------------------------
# Equity option
# ---------------------------------------------------------------------------

_EQ_BODY: dict[str, object] = {
    "trade_id": "eq-golden",
    "option_type": "Put",
    "strike": 110.0,
    "quantity": 3.0,
    "expiry_date": "2027-01-15",
    "settlement": "Cash",
}


def _equity_bytes(body: dict[str, object]) -> bytes:
    curves = [
        te._resolved_curve(_D, role="discount", name="USD-DISC"),
        te._resolved_curve(
            _DV, role="dividend", name="AAPL-DIV", points=[te._deposit_point(rate=0.01)]
        ),
    ]
    return build_equity_option_request(
        [te._trade(body=body)],
        resolved=te._resolved(curves=curves, vol_surfaces=[te._vol_surface(_V)]),
    )


def test_equity_option_type_is_required() -> None:
    """A missing option type used to price a call."""

    body = {k: v for k, v in _EQ_BODY.items() if k != "option_type"}
    with pytest.raises(InvalidTradeFieldError) as exc_info:
        _equity_bytes(body)
    assert _invalid(exc_info)["field"] == "option_type"


def test_equity_explicit_defaults_are_byte_identical() -> None:
    body = {**_EQ_BODY, "multiplier": 1, "exercise_type": "European"}
    assert _equity_bytes(body).hex() == _equity_bytes(dict(_EQ_BODY)).hex()


def test_equity_multiplier_scales_the_wire_quantity() -> None:
    raw = _equity_bytes({**_EQ_BODY, "multiplier": 100})
    option = PriceEquityOptionRequestT.InitFromPackedBuf(raw, 0).options[0].option
    assert option.quantity == pytest.approx(300.0)


@pytest.mark.parametrize(
    ("extra", "field"),
    [
        ({"multiplier": 0}, "multiplier"),
        ({"multiplier": "100"}, "multiplier"),
        ({"exercise_type": "American"}, "exercise_type"),
        ({"pricer_override": {"engine_type": "BinomialCRR"}}, "pricer_override"),
        ({"option_type": "call"}, "option_type"),
        ({"settlement": "Physically"}, "settlement"),
        ({"payoff_type": "EquityCashOrNothingPayoff"}, "payoff_type"),
        ({"payoff_type": "EquityAssetOrNothingPayoff"}, "payoff_type"),
        ({"barrier": {"barrier_type": "UpOut", "barrier": 120.0}}, "barrier"),
        ({"barrierFeature": {"barrierType": "DownIn"}}, "barrierFeature"),
    ],
)
def test_equity_unpriceable_input_is_invalid_trade_field(
    extra: dict[str, object], field: str
) -> None:
    with pytest.raises(InvalidTradeFieldError) as exc_info:
        _equity_bytes({**_EQ_BODY, **extra})
    assert _invalid(exc_info)["field"] == field


def test_equity_strike_and_expiry_are_required() -> None:
    body = {k: v for k, v in _EQ_BODY.items() if k not in ("strike", "expiry_date")}
    with pytest.raises(EquityOptionMissingTradeFieldsError) as exc_info:
        _equity_bytes(body)
    assert exc_info.value.status_code == 422
    assert exc_info.value.code == "equity_option_missing_trade_fields"
    assert [d["field"] for d in exc_info.value.details or []] == ["strike", "expiry_date"]


# ---------------------------------------------------------------------------
# IR swap
# ---------------------------------------------------------------------------


_SWAP_RESOLVED = ts._resolved()


def _swap_bytes(**body: object) -> bytes:
    return build_swap_ir_request([_with(ts._trade(), "swap", body)], resolved=_SWAP_RESOLVED)


def _vanilla(raw: bytes) -> Any:
    return PriceVanillaSwapRequestT.InitFromPackedBuf(raw, 0).swaps[0].vanillaSwap


_LEG_DEFAULT_SCHEDULE = {
    "calendar": "TARGET",
    "convention": "ModifiedFollowing",
    "termination_date_convention": "ModifiedFollowing",
    "date_generation_rule": "Forward",
    "end_of_month": False,
}


def test_swap_explicit_defaults_are_byte_identical() -> None:
    """Stating every default (calendar and floating conventions from Euribor 6M) changes no byte."""

    explicit = _swap_bytes(
        swap_type="Payer",
        fixed_leg={
            "day_counter": "Thirty360",
            "payment_convention": "ModifiedFollowing",
            "schedule": {**_LEG_DEFAULT_SCHEDULE, "frequency": "Annual"},
        },
        floating_leg={
            "spread": 0.0,
            "day_counter": "Actual360",
            "payment_convention": "ModifiedFollowing",
            "schedule": {**_LEG_DEFAULT_SCHEDULE, "frequency": "Semiannual"},
        },
    )
    # The same trade without the keys: the swap_ir golden pins that one
    # against main.
    assert explicit.hex() == _swap_bytes().hex()


def test_swap_leg_conventions_and_spread_reach_the_wire() -> None:
    swap = _vanilla(
        _swap_bytes(
            fixed_leg={
                "day_counter": "Actual360",
                "payment_convention": "Following",
                "schedule": {"frequency": "Semiannual", "calendar": "UnitedStates"},
            },
            floating_leg={
                "spread": 0.0025,
                "day_counter": "Actual365Fixed",
                "schedule": {"frequency": "Quarterly", "calendar": "UnitedKingdom"},
            },
        )
    )
    assert swap.fixedLeg.dayCounter == DayCounter.Actual360
    assert swap.fixedLeg.paymentConvention == BusinessDayConvention.Following
    assert swap.fixedLeg.schedule.frequency == Frequency.Semiannual
    assert swap.fixedLeg.schedule.calendar == Calendar.UnitedStates
    assert swap.floatingLeg.coupons.spread == pytest.approx(0.0025)
    assert swap.floatingLeg.dayCounter == DayCounter.Actual365Fixed
    assert swap.floatingLeg.schedule.frequency == Frequency.Quarterly
    assert swap.floatingLeg.schedule.calendar == Calendar.UnitedKingdom


@pytest.mark.parametrize(
    ("body", "field"),
    [
        ({"swap_type": "Pay"}, "swap_type"),
        (
            {"fixed_leg": {"day_counter": "30/360", "schedule": {"frequency": "Annual"}}},
            "fixed_leg.day_counter",
        ),
        (
            {
                "fixed_leg": {
                    "day_counter": "Thirty360",
                    "schedule": {"frequency": "Annual", "calendar": "London"},
                }
            },
            "fixed_leg.schedule.calendar",
        ),
        ({"floating_leg": {"spread": "10bp"}}, "floating_leg.spread"),
        ({"floating_leg": []}, "floating_leg"),
    ],
)
def test_swap_bad_field_is_invalid_trade_field(body: dict[str, object], field: str) -> None:
    with pytest.raises(InvalidTradeFieldError) as exc_info:
        _swap_bytes(**body)
    assert _invalid(exc_info)["field"] == field


def test_ois_swap_spread_and_payment_calendar_follow_the_body() -> None:
    trade = IrSwapTrade(
        swap_id=None,
        name="t-1",
        swap={
            **to._swap_trade().swap,
            "fixed_leg": {
                "day_counter": "Actual365Fixed",
                "schedule": {"calendar": "UnitedKingdom", "frequency": "Annual"},
            },
            "floating_leg": {"spread": 0.001, "schedule": {"calendar": "UnitedKingdom"}},
        },
    )
    raw = build_swap_ir_request([trade], resolved=to._resolved(to._sonia()))
    ois = PriceOisSwapRequestT.InitFromPackedBuf(raw, 0).swaps[0].oisSwap
    assert ois.overnightLeg.coupons.spread == pytest.approx(0.001)
    for leg in (ois.fixedLeg, ois.overnightLeg):
        assert leg.schedule.calendar == Calendar.UnitedKingdom
        assert leg.paymentCalendar == Calendar.UnitedKingdom
        assert leg.paymentLag == 0


def test_ois_swap_rejects_a_floating_day_counter() -> None:
    trade = IrSwapTrade(
        swap_id=None,
        name="t-1",
        swap={**to._swap_trade().swap, "floating_leg": {"day_counter": "Actual365Fixed"}},
    )
    with pytest.raises(InvalidTradeFieldError) as exc_info:
        build_swap_ir_request([trade], resolved=to._resolved(to._sonia()))
    assert _invalid(exc_info)["field"] == "floating_leg.day_counter"


# ---------------------------------------------------------------------------
# Swaption
# ---------------------------------------------------------------------------


def _swaption(**body: object) -> Any:
    raw = build_swaption_request([_with(tw._trade(), "swaption", body)], resolved=tw._resolved())
    return PriceSwaptionRequestT.InitFromPackedBuf(raw, 0).swaptions[0].swaption


def test_swaption_defaults_are_european_physical_otc() -> None:
    swaption = _swaption()
    assert swaption.exerciseType == ExerciseType.European
    assert swaption.settlementType == SettlementType.Physical
    assert swaption.settlementMethod == SettlementMethod.PhysicalOTC
    assert swaption.exerciseDates is None


def test_swaption_explicit_defaults_encode_the_same_swaption() -> None:
    implicit = _swaption()
    explicit = _swaption(
        exercise_type="European",
        settlement_type="Physical",
        settlement_method="PhysicalOTC",
        swap_type="Payer",
    )
    for attr in ("exerciseType", "settlementType", "settlementMethod", "exerciseDate"):
        assert getattr(explicit, attr) == getattr(implicit, attr)


def test_swaption_bermudan_dates_reach_the_wire() -> None:
    swaption = _swaption(
        exercise_type="Bermudan",
        exercise_dates=["2026-01-15", "2027-01-15"],
    )
    assert swaption.exerciseType == ExerciseType.Bermudan
    assert swaption.exerciseDates == [b"2026-01-15", b"2027-01-15"]


def test_swaption_bermudan_does_not_need_exercise_date() -> None:
    trade = SwaptionTrade(
        swaption_id=None,
        name="s",
        swaption={
            "notional": 1_000_000.0,
            "strike": 0.035,
            "exercise_type": "Bermudan",
            "exercise_dates": ["2026-01-15", "2027-01-15"],
            "effective_date": "2026-01-17",
            "termination_date": "2031-01-17",
            "swap_type": "Payer",
        },
    )
    raw = build_swaption_request([trade], resolved=tw._resolved())
    swaption = PriceSwaptionRequestT.InitFromPackedBuf(raw, 0).swaptions[0].swaption
    assert swaption.exerciseDate is None
    assert swaption.exerciseType == ExerciseType.Bermudan


def test_swaption_american_and_cash_settlement_reach_the_wire() -> None:
    swaption = _swaption(
        exercise_type="American",
        settlement_type="Cash",
        settlement_method="ParYieldCurve",
    )
    assert swaption.exerciseType == ExerciseType.American
    assert swaption.settlementType == SettlementType.Cash
    assert swaption.settlementMethod == SettlementMethod.ParYieldCurve


@pytest.mark.parametrize(
    ("body", "field"),
    [
        ({"exercise_type": "Bermuda"}, "exercise_type"),
        ({"exercise_type": "Bermudan", "exercise_dates": ["2026-01-15"]}, "exercise_dates"),
        ({"exercise_dates": ["2026-01-15", "2027-01-15"]}, "exercise_dates"),
        ({"settlement_type": "Cash"}, "settlement_method"),
        ({"settlement_type": "Cash", "settlement_method": "PhysicalOTC"}, "settlement_method"),
        ({"settlement_method": "ParYieldCurve"}, "settlement_method"),
        ({"swap_type": "Long"}, "swap_type"),
    ],
)
def test_swaption_bad_field_is_invalid_trade_field(body: dict[str, object], field: str) -> None:
    with pytest.raises(InvalidTradeFieldError) as exc_info:
        _swaption(**body)
    assert _invalid(exc_info)["field"] == field


@pytest.mark.parametrize("kind", ["Black", "ShiftedBlack", "Bachelier"])
@pytest.mark.parametrize("style", ["Bermudan", "American"])
def test_swaption_early_exercise_needs_a_lattice_model(kind: str, style: str) -> None:
    body: dict[str, object] = {"exercise_type": style}
    if style == "Bermudan":
        body["exercise_dates"] = ["2026-01-15", "2027-01-15"]
    resolved = tw._resolved(models=[tw._model(kind=kind, payload={})])
    with pytest.raises(InvalidTradeFieldError) as exc_info:
        build_swaption_request([_with(tw._trade(), "swaption", body)], resolved=resolved)
    detail = _invalid(exc_info)
    assert detail["field"] == "exercise_type"
    assert detail["allowed"] == ["European"]


def test_swaption_european_on_black_is_accepted() -> None:
    resolved = tw._resolved(models=[tw._model(kind="Black", payload={})])
    raw = build_swaption_request([tw._trade()], resolved=resolved)
    swaption = PriceSwaptionRequestT.InitFromPackedBuf(raw, 0).swaptions[0].swaption
    assert swaption.exerciseType == ExerciseType.European


def test_swaption_bermudan_without_dates_is_missing_trade_field() -> None:
    with pytest.raises(SwaptionMissingTradeFieldsError) as exc_info:
        _swaption(exercise_type="Bermudan")
    assert [d["field"] for d in exc_info.value.details or []] == ["exercise_dates"]
