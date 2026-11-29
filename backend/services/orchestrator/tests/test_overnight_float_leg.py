"""Overnight float index → ``OvernightCoupons`` (swap_ir + swaption underlying).

Engine >= 0.10.0 rejects ``IborCoupons`` on an overnight index ("floating_leg.
coupons is IborCoupons but its index 'SONIA' is an overnight index: use
OvernightCoupons") and accepts ``OvernightCoupons`` only on
``OisSwap.overnight_leg`` (``docs/http-api.md@v0.11.0`` § "Swap legs"). So a
``/v1/price/swap/ir`` swap whose float index is REGISTERED as overnight
(``IndexDef.index_type == Overnight`` — never the name) goes out as an
``OisSwap`` on ``PriceOisSwap``, and a swaption on such an index takes an
``OisSwap`` underlying. IBOR indices keep the ``VanillaSwap`` /
``IborCoupons`` wire byte-for-byte (the existing goldens in
``test_swap_ir_engine_io.py`` / ``test_swaption_engine_io.py``).

The golden hex below pins the overnight wire; the decode-back assertions pin
the mapping (what each byte means), so the golden is not opaque.
"""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import date

import flatbuffers
import pytest

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.PayReceive import PayReceive
from quantra_common.engine_client._generated.quantra.enums.RateAveragingType import (
    RateAveragingType,
)
from quantra_common.engine_client._generated.quantra.FixedCoupons import FixedCoupons
from quantra_common.engine_client._generated.quantra.IborCoupons import IborCoupons
from quantra_common.engine_client._generated.quantra.IndexType import IndexType
from quantra_common.engine_client._generated.quantra.OisSwap import OisSwap
from quantra_common.engine_client._generated.quantra.OisSwapResponse import OisSwapResponseT
from quantra_common.engine_client._generated.quantra.OvernightCoupons import OvernightCoupons
from quantra_common.engine_client._generated.quantra.PriceOisSwapRequest import (
    PriceOisSwapRequest,
)
from quantra_common.engine_client._generated.quantra.PriceOisSwapResponse import (
    PriceOisSwapResponseT,
)
from quantra_common.engine_client._generated.quantra.PriceSwaptionRequest import (
    PriceSwaptionRequest,
)
from quantra_common.engine_client._generated.quantra.PriceVanillaSwapRequest import (
    PriceVanillaSwapRequest,
)
from quantra_common.engine_client._generated.quantra.SwapCoupons import SwapCoupons
from quantra_common.engine_client._generated.quantra.SwapLeg import SwapLeg
from quantra_common.engine_client._generated.quantra.SwapLegResult import SwapLegResultT
from quantra_common.engine_client._generated.quantra.SwaptionUnderlying import (
    SwaptionUnderlying,
)
from quantra_common.engine_client._generated.quantra.VanillaSwap import VanillaSwap
from quantra_orchestrator.pricing._translator import (
    CurveRole,
    CurveTranslationError,
    ResolvedMarketData,
    build_pricing_from_resolved,
    forwarding_index_is_overnight,
    resolved_curve_id,
)
from quantra_orchestrator.pricing.concurrency import EngineBatch
from quantra_orchestrator.pricing.swap_ir.engine_io import (
    SWAP_IR_ENGINE_RPC,
    SWAP_IR_OIS_ENGINE_RPC,
    build_swap_ir_request,
    decode_swap_ir_request_wire,
    decode_swap_ir_response,
    price_swap_ir_batch,
    swap_ir_engine_rpc,
)
from quantra_orchestrator.pricing.swap_ir.models import (
    IrSwapTrade,
    ResolvedCurve,
    ResolvedIndex,
)
from quantra_orchestrator.pricing.swaption.engine_io import build_swaption_request
from quantra_orchestrator.pricing.swaption.models import (
    ResolvedSwaptionModel,
    ResolvedVolSurface,
    SwaptionTrade,
)

_DISCOUNT_ID = uuid.UUID("11111111-1111-1111-1111-111111111111")
_FORWARDING_ID = uuid.UUID("22222222-2222-2222-2222-222222222222")
_VOL_ID = uuid.UUID("33333333-3333-3333-3333-333333333333")
_MODEL_ID = uuid.UUID("44444444-4444-4444-4444-444444444444")

# SwapLeg vtable offsets (generated reader): a non-zero table offset means the
# field is physically present on the wire (vs the reader's default for absent).
_LEG_OFFSET_DAY_COUNTER = 14
_LEG_OFFSET_PAYMENT_CALENDAR = 18
_LEG_OFFSET_PAYMENT_LAG = 20
# OvernightCoupons vtable offsets: averaging_method / lookback_days /
# lockout_days / apply_observation_shift (presence-required on the engine).
_ON_OFFSETS_PRESENCE_REQUIRED = (8, 10, 12, 14)


def _deposit_point(rate: float) -> dict[str, object]:
    return {
        "point_type": "DepositHelper",
        "point": {
            "tenor": {"n": 1, "unit": "Years"},
            "rate": rate,
            "fixing_days": 0,
            "calendar": "UnitedKingdom",
            "business_day_convention": "ModifiedFollowing",
            "day_counter": "Actual365Fixed",
        },
    }


def _curve(curve_id: uuid.UUID, name: str, rate: float) -> ResolvedCurve:
    return ResolvedCurve(
        id=curve_id,
        name=name,
        currency="GBP",
        day_counter="Actual365Fixed",
        reference_date=date(2026, 5, 13),
        points=[_deposit_point(rate)],
        body={"interpolator": "LogLinear"},
    )


def _sonia(kind: str = "Overnight", name: str = "SONIA") -> ResolvedIndex:
    """The seeded SONIA index (``scripts/seed_demo_entities.py`` shape), inline.

    The IBOR-typed variant gets a 6M tenor (an IBOR index needs one).
    """

    return ResolvedIndex(
        id=None,
        name=name,
        kind=kind,
        currency="GBP",
        calendar="UnitedKingdom",
        day_counter="Actual365Fixed",
        body={
            "id": name,
            "name": name,
            "index_type": kind,
            "currency": "GBP",
            "tenor_number": 0 if "Overnight" in kind else 6,
            "tenor_time_unit": "Days" if "Overnight" in kind else "Months",
            "fixing_days": 0,
            "calendar": "UnitedKingdom",
            "day_counter": "Actual365Fixed",
        },
    )


def _resolved(index: ResolvedIndex | None, **extra: object) -> ResolvedMarketData:
    discount = _curve(_DISCOUNT_ID, "GBP-DISC", 0.0425)
    forwarding = _curve(_FORWARDING_ID, "GBP-FWD", 0.0430)
    return ResolvedMarketData(
        as_of="2026-05-13",
        curves=(discount, forwarding),
        quotes=(),
        curve_roles={
            CurveRole.DISCOUNT: resolved_curve_id(discount),
            CurveRole.FORWARDING: resolved_curve_id(forwarding),
        },
        index=index,
        **extra,  # type: ignore[arg-type]
    )


def _swap_trade() -> IrSwapTrade:
    return IrSwapTrade(
        swap_id=None,
        name="t-1",
        swap={
            "notional": 1_000_000.0,
            "fixed_rate": 0.035,
            "swap_type": "Payer",
            "effective_date": "2026-06-15",
            "termination_date": "2031-06-15",
            "fixed_leg": {"day_counter": "Actual365Fixed", "schedule": {"frequency": "Annual"}},
        },
    )


def _fixed_coupons(leg: SwapLeg) -> FixedCoupons:
    assert leg.CouponsType() == SwapCoupons.FixedCoupons
    table = leg.Coupons()
    coupons = FixedCoupons()
    coupons.Init(table.Bytes, table.Pos)
    return coupons


def _overnight_coupons(leg: SwapLeg) -> OvernightCoupons:
    assert leg.CouponsType() == SwapCoupons.OvernightCoupons
    table = leg.Coupons()
    coupons = OvernightCoupons()
    coupons.Init(table.Bytes, table.Pos)
    return coupons


def _ibor_coupons(leg: SwapLeg) -> IborCoupons:
    assert leg.CouponsType() == SwapCoupons.IborCoupons
    table = leg.Coupons()
    coupons = IborCoupons()
    coupons.Init(table.Bytes, table.Pos)
    return coupons


def _assert_overnight_coupons(leg: SwapLeg, index_id: bytes) -> None:
    """The engine-0.11.0 ``OvernightCoupons`` contract with QuantLib's OIS defaults."""

    coupons = _overnight_coupons(leg)
    assert coupons.Index().Id() == index_id
    assert coupons.Spread() == pytest.approx(0.0)
    for offset in _ON_OFFSETS_PRESENCE_REQUIRED:
        assert coupons._tab.Offset(offset) != 0, f"OvernightCoupons slot {offset} absent"
    assert coupons.AveragingMethod() == RateAveragingType.Compound
    assert coupons.LookbackDays() == 0
    assert coupons.LockoutDays() == 0
    assert coupons.ApplyObservationShift() is False
    assert coupons.TelescopicValueDates() is False
    # Not read by the engine with OvernightCoupons (the index's day count
    # accrues): the orchestrator does not send one.
    assert leg._tab.Offset(_LEG_OFFSET_DAY_COUNTER) == 0


# ---------------------------------------------------------------------------
# The predicate: index_type decides, never the name
# ---------------------------------------------------------------------------


def test_predicate_reads_the_registered_index_type() -> None:
    assert forwarding_index_is_overnight(_resolved(_sonia())) is True
    assert forwarding_index_is_overnight(_resolved(_sonia(kind="OvernightIndex"))) is True
    # The name alone does not make an index overnight ...
    assert forwarding_index_is_overnight(_resolved(_sonia(kind="IborIndex"))) is False
    # ... and an overnight index under any name is overnight.
    assert forwarding_index_is_overnight(_resolved(_sonia(name="MY_ON_RATE"))) is True
    # No resolved index: the question has no answer (422, no placeholder index).
    with pytest.raises(CurveTranslationError):
        forwarding_index_is_overnight(_resolved(None))


def test_predicate_agrees_with_the_registered_index_def() -> None:
    """The predicate and ``rates.indices`` read the same ``IndexDef``."""

    resolved = _resolved(_sonia())
    pricing = build_pricing_from_resolved(resolved)
    registered = {idx.id: idx for idx in pricing.rates.indices}
    assert registered["SONIA"].indexType == IndexType.Overnight


# ---------------------------------------------------------------------------
# swap_ir
# ---------------------------------------------------------------------------

# Re-captured for engine 0.17.5: every request root now carries `price_only` (written
# false by ForceDefaults); decoded, the request is otherwise identical to the 0.17.3 bytes.
_SWAP_IR_SONIA_GOLDEN_HEX = (
    "14000000000000000c0010000c000800070006000c0000000000000108000000540200000100000004000000"
    "06ffffff0c00000008000e000800040008000000280000005801000000001e00340033002c00200000001c00"
    "00001b001a00140013000c00080004001e000000300000005800000090000000000000030000000000002402"
    "bc0000000000000080842e4100000000e4000000000000012400000032323232323232322d323232322d3232"
    "32322d323232322d323232323232323232323232000000002400000031313131313131312d313131312d3131"
    "31312d313131312d3131313131313131313131310000120022001c00140013000c0008000700060012000000"
    "0000000000000000000000000000000000000000000000000c00000000000600080004000600000004000000"
    "05000000534f4e494100000038ffffff00000000020202000c00000018000000000000240a00000032303331"
    "2d30362d313500000a000000323032362d30362d3135000003000000474250001c0030002f0028001c000000"
    "180017001600150010000f00080004001c0000002c0000005800000000000001000000000024020168000000"
    "0000000080842e410000000090000000000000002400000031313131313131312d313131312d313131312d31"
    "3131312d313131313131313131313131000006000c00040006000000ec51b81e85eba13f1400180017001000"
    "0c000b000a000900080007001400000000000000020202000c00000018000000000000240a00000032303331"
    "2d30362d313500000a000000323032362d30362d31350000030000004742500000001600140010000c000000"
    "080000000000000000000400160000001c0000002c000000000200000c0200000c000a000900080007000600"
    "0c0000000000000000000a000c000800000004000a000000080000005c01000002000000b000000004000000"
    "68ffffff100000001c000000000004015c0000000a000000323032362d30352d313300000100000004000000"
    "58ffffff18000000000000011000180010000c0008000700060005001000000000010224000000000c000000"
    "6abc74931804a63fccfeffff00000008010000002400000032323232323232322d323232322d323232322d32"
    "3232322d323232323232323232323232000000001000140010000f000e000d00080004001000000010000000"
    "1c00000000000401680000000a000000323032362d30352d31330000010000000c00000008000c000b000400"
    "08000000180000000000000110001c0010000c00080007000600050010000000000102240000000010000000"
    "c3f5285c8fc2a53f0000000080ffffff00000008010000002400000031313131313131312d313131312d3131"
    "31312d313131312d31313131313131313131313100000000010000001c000000180020001c00180017001000"
    "0c000b000a00090008000400180000001c00000000010024000000002000000000000001240000002c000000"
    "030000004742500008000c000800070008000000000000000000000005000000534f4e494100000005000000"
    "534f4e49410000000a000000323032362d30352d313300000a000000323032362d30352d31330000"
)


def test_swap_ir_sonia_goes_out_as_an_ois_swap_golden() -> None:
    resolved = _resolved(_sonia())
    assert swap_ir_engine_rpc(resolved) is SWAP_IR_OIS_ENGINE_RPC
    assert SWAP_IR_OIS_ENGINE_RPC is EngineRpc.PRICE_OIS_SWAP

    raw = build_swap_ir_request([_swap_trade()], resolved=resolved)
    assert raw.hex() == _SWAP_IR_SONIA_GOLDEN_HEX

    request = PriceOisSwapRequest.GetRootAs(raw, 0)
    assert request.IncludeFlows() is True
    assert request.SwapsLength() == 1
    ois = request.Swaps(0).OisSwap()
    fixed_leg, overnight_leg = ois.FixedLeg(), ois.OvernightLeg()
    assert fixed_leg.PayReceive() == PayReceive.Pay
    assert overnight_leg.PayReceive() == PayReceive.Receive
    assert fixed_leg.Currency() == b"GBP"
    assert overnight_leg.Currency() == b"GBP"
    assert fixed_leg.Notional() == pytest.approx(1_000_000.0)
    assert overnight_leg.Notional() == pytest.approx(1_000_000.0)
    assert _fixed_coupons(fixed_leg).Rate() == pytest.approx(0.035)
    _assert_overnight_coupons(overnight_leg, b"SONIA")
    # payment_calendar / payment_lag: presence-required on /price-ois-swap;
    # the schedule calendar and no lag (what the vanilla wire's absent meant).
    for leg in (fixed_leg, overnight_leg):
        assert leg._tab.Offset(_LEG_OFFSET_PAYMENT_CALENDAR) != 0
        assert leg._tab.Offset(_LEG_OFFSET_PAYMENT_LAG) != 0
        # Calendars default to the index calendar (SONIA: UnitedKingdom).
        assert leg.PaymentCalendar() == Calendar.UnitedKingdom
        assert leg.PaymentLag() == 0
        assert leg.Schedule().Calendar() == Calendar.UnitedKingdom
        assert leg.DiscountingCurve() == str(_DISCOUNT_ID).encode()
    assert overnight_leg.ForwardingCurve() == str(_FORWARDING_ID).encode()
    assert fixed_leg.ForwardingCurve() is None


def test_swap_ir_ibor_index_keeps_the_vanilla_wire() -> None:
    """An IBOR-typed index named "SONIA" is still IborCoupons on a VanillaSwap."""

    resolved = _resolved(_sonia(kind="IborIndex"))
    assert swap_ir_engine_rpc(resolved) is SWAP_IR_ENGINE_RPC
    raw = build_swap_ir_request([_swap_trade()], resolved=resolved)
    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    vs = request.Swaps(0).VanillaSwap()
    assert _ibor_coupons(vs.FloatingLeg()).Index().Id() == b"SONIA"
    assert vs.FloatingLeg()._tab.Offset(_LEG_OFFSET_PAYMENT_LAG) == 0


def test_swap_ir_wire_decoder_names_the_ois_root() -> None:
    """The trace's wire view decodes OIS bytes under the ``PriceOisSwap`` names."""

    ois = decode_swap_ir_request_wire(
        build_swap_ir_request([_swap_trade()], resolved=_resolved(_sonia()))
    )
    entry = ois["swaps"][0]
    assert "ois_swap" in entry
    assert "overnight_leg" in entry["ois_swap"]

    vanilla = decode_swap_ir_request_wire(
        build_swap_ir_request([_swap_trade()], resolved=_resolved(_sonia(kind="IborIndex")))
    )
    assert "vanilla_swap" in vanilla["swaps"][0]


def _ois_response_bytes(npv: float) -> bytes:
    row = OisSwapResponseT()
    row.npv = npv
    row.fairRate = 0.041
    row.fairSpread = -0.006
    legs = []
    for leg_npv in (-npv, 2 * npv):
        leg = SwapLegResultT()
        leg.npv = leg_npv
        leg.npvReporting = leg_npv
        leg.flows = []
        legs.append(leg)
    row.legs = legs
    response = PriceOisSwapResponseT()
    response.swaps = [row]
    builder = flatbuffers.Builder(256)
    builder.Finish(response.Pack(builder))
    return bytes(builder.Output())


def test_decode_ois_response() -> None:
    [result] = decode_swap_ir_response(_ois_response_bytes(123.5), expected_count=1, overnight=True)
    assert result.npv == pytest.approx(123.5)
    assert result.extras == {"fair_rate": pytest.approx(0.041), "fair_spread": -0.006}
    assert result.leg_npvs == [
        {"role": "fixed", "npv": pytest.approx(-123.5)},
        {"role": "floating", "npv": pytest.approx(247.0)},
    ]


class _FakeEngine(EngineClient):
    def __init__(self, response: bytes) -> None:
        self.calls: list[tuple[EngineRpc, bytes]] = []
        self._response = response

    async def call(self, rpc: EngineRpc, request_bytes: bytes) -> bytes:
        self.calls.append((rpc, request_bytes))
        return self._response

    async def close(self) -> None:
        return None


async def test_price_batch_sends_sonia_on_price_ois_swap() -> None:
    engine = _FakeEngine(_ois_response_bytes(42.0))
    batch: EngineBatch[IrSwapTrade] = EngineBatch(trades=(_swap_trade(),), shared_inputs={})
    results: Sequence[object] = await price_swap_ir_batch(
        engine, batch, resolved=_resolved(_sonia())
    )
    assert [rpc for rpc, _ in engine.calls] == [EngineRpc.PRICE_OIS_SWAP]
    assert results[0].npv == pytest.approx(42.0)  # type: ignore[attr-defined]


# ---------------------------------------------------------------------------
# swaption underlying
# ---------------------------------------------------------------------------


def _swaption_resolved(index: ResolvedIndex | None) -> ResolvedMarketData:
    vol = ResolvedVolSurface(
        id=_VOL_ID,
        name="GBP-VOL",
        kind="SwaptionVolSpec",
        payload={"swap_index_id": "EUR_SWAP_6M", "base": {"constant_vol": 0.2}},
    )
    model = ResolvedSwaptionModel(
        id=_MODEL_ID,
        name="HW-LATTICE",
        kind="HullWhiteLattice",
        payload={"hw_a": 0.05, "hw_sigma": 0.01},
    )
    return _resolved(index, vol_surfaces=(vol,), models=(model,))


def _swaption_trade() -> SwaptionTrade:
    return SwaptionTrade(
        swaption_id=None,
        name="s-1",
        swaption={
            "notional": 1_000_000.0,
            "strike": 0.035,
            "exercise_date": "2027-05-13",
            "effective_date": "2027-05-17",
            "termination_date": "2032-05-17",
            "swap_type": "Payer",
            "fixed_leg": {"day_counter": "Actual365Fixed", "schedule": {"frequency": "Annual"}},
        },
    )


# Re-captured for engine 0.17.5: every request root now carries `price_only` (written
# false by ForceDefaults); decoded, the request is otherwise identical to the 0.17.3 bytes.
_SWAPTION_SONIA_GOLDEN_HEX = (
    "14000000000000000c0010000c000800070006000c0000000000000008000000ec0200000100000010000000"
    "00000a0010000c00080004000a0000000c000000340000006c0000002400000034343434343434342d343434"
    "342d343434342d343434342d343434343434343434343434000000002400000033333333333333332d333333"
    "332d333333332d333333332d3333333333333333333333330000120014001300120011000c0000000b000400"
    "120000001800000000000002280200000000000008000e000800040008000000280000005001000000001e00"
    "340033002c00200000001c0000001b001a00140013000c00080004001e000000300000005800000090000000"
    "000000030000000000002402b40000000000000080842e4100000000dc000000000000012400000032323232"
    "323232322d323232322d323232322d323232322d323232323232323232323232000000002400000031313131"
    "313131312d313131312d313131312d313131312d3131313131313131313131310000120020001c0014001300"
    "0c000800070006001200000000000000000000000000000000000000000000000000000004000000bafdffff"
    "0400000005000000534f4e494100000038ffffff00000000020202000c00000018000000000000240a000000"
    "323033322d30352d313700000a000000323032372d30352d3137000003000000474250001c0030002f002800"
    "1c000000180017001600150010000f00080004001c0000002c00000058000000000000010000000000240201"
    "680000000000000080842e410000000090000000000000002400000031313131313131312d313131312d3131"
    "31312d313131312d313131313131313131313131000006000c00040006000000ec51b81e85eba13f14001800"
    "170010000c000b000a000900080007001400000000000000020202000c00000018000000000000240a000000"
    "323033322d30352d313700000a000000323032372d30352d3137000003000000474250000a00000032303237"
    "2d30352d313300000000160018001400100000000c000000080000000000040016000000200000002c000000"
    "780100004c030000580300000c00080007000600050004000c0000000001000008000c000800040008000000"
    "080000007c000000010000000400000076ffffff1c000000000000023800000000000e002400230014000c00"
    "080007000e00000000000000320000007b14ae47e17a843f9a9999999999a93f000000000000000324000000"
    "34343434343434342d343434342d343434342d343434342d3434343434343434343434340000000001000000"
    "04000000eeffffff18000000000000028400000000000a0012000c000b0004000a0000001400000000000001"
    "5800000000000600080004000600000018000000140020001c001b001a001900180017000c00040014000000"
    "9a9999999999c93f00000000000000000000000100010220040000000a000000323032362d30352d31330000"
    "0b0000004555525f535741505f364d002400000033333333333333332d333333332d333333332d333333332d"
    "33333333333333333333333300000a000c000800000004000a000000080000005c01000002000000b0000000"
    "0400000068ffffff100000001c000000000004015c0000000a000000323032362d30352d3133000001000000"
    "0400000058ffffff18000000000000011000180010000c000800070006000500100000000001022400000000"
    "0c0000006abc74931804a63fccfeffff00000008010000002400000032323232323232322d323232322d3232"
    "32322d323232322d323232323232323232323232000000001000140010000f000e000d000800040010000000"
    "100000001c00000000000401680000000a000000323032362d30352d31330000010000000c00000008000c00"
    "0b00040008000000180000000000000110001c0010000c000800070006000500100000000001022400000000"
    "10000000c3f5285c8fc2a53f0000000080ffffff00000008010000002400000031313131313131312d313131"
    "312d313131312d313131312d31313131313131313131313100000000010000001c000000180020001c001800"
    "170010000c000b000a00090008000400180000001c0000000001002400000000200000000000000124000000"
    "2c000000030000004742500008000c000800070008000000000000000000000005000000534f4e4941000000"
    "05000000534f4e49410000000a000000323032362d30352d313300000a000000323032362d30352d31330000"
)


def test_swaption_on_sonia_takes_an_ois_underlying_golden() -> None:
    raw = build_swaption_request([_swaption_trade()], resolved=_swaption_resolved(_sonia()))
    assert raw.hex() == _SWAPTION_SONIA_GOLDEN_HEX

    swaption = PriceSwaptionRequest.GetRootAs(raw, 0).Swaptions(0).Swaption()
    assert swaption.UnderlyingType() == SwaptionUnderlying.OisSwap
    table = swaption.Underlying()
    ois = OisSwap()
    ois.Init(table.Bytes, table.Pos)
    fixed_leg, overnight_leg = ois.FixedLeg(), ois.OvernightLeg()
    assert fixed_leg.PayReceive() == PayReceive.Pay
    assert overnight_leg.PayReceive() == PayReceive.Receive
    assert overnight_leg.Currency() == b"GBP"
    assert _fixed_coupons(fixed_leg).Rate() == pytest.approx(0.035)
    _assert_overnight_coupons(overnight_leg, b"SONIA")
    # The underlying is built like a /v1 OIS swap: payment calendar = the
    # schedule calendar (SONIA's), no payment lag, both stated on the wire.
    for leg in (fixed_leg, overnight_leg):
        assert leg.PaymentCalendar() == Calendar.UnitedKingdom
        assert leg.PaymentLag() == 0
        assert leg.DiscountingCurve() == str(_DISCOUNT_ID).encode()
    assert overnight_leg.ForwardingCurve() == str(_FORWARDING_ID).encode()


def test_swaption_on_ibor_keeps_the_vanilla_underlying() -> None:
    raw = build_swaption_request(
        [_swaption_trade()], resolved=_swaption_resolved(_sonia(kind="IborIndex"))
    )
    swaption = PriceSwaptionRequest.GetRootAs(raw, 0).Swaptions(0).Swaption()
    assert swaption.UnderlyingType() == SwaptionUnderlying.VanillaSwap
    table = swaption.Underlying()
    vs = VanillaSwap()
    vs.Init(table.Bytes, table.Pos)
    assert _ibor_coupons(vs.FloatingLeg()).Index().Id() == b"SONIA"
