"""Unit tests for ``pricing/swap_ir/engine_io.py``.

The wire layer is a thin FB encoder + decoder around
``EngineClient.call``. These tests pin every contract a
downstream consumer (route handler / live engine) relies on:

* ``SWAP_IR_ENGINE_RPC`` is exactly :attr:`EngineRpc.PRICE_VANILLA_SWAP`
  — the plan's placeholder ``PRICE_SWAP_IR`` resolves here;
  the engine has no separate IR-swap RPC.
* ``build_swap_ir_request`` produces a valid
  ``PriceVanillaSwapRequest`` flatbuffer with the per-trade
  overrides applied (notional / fixed_rate / swap_type / dates).
* ``build_swap_ir_request`` always lands its canonical curve +
  index in ``Pricing.rates`` regardless of how loose the trade
  bodies are.
* ``decode_swap_ir_response`` round-trips a synthesised
  ``PriceVanillaSwapResponse`` flatbuffer and rejects every
  malformed shape (empty, malformed root, count mismatch).
* ``price_swap_ir_batch`` calls ``EngineClient.call`` exactly once
  per batch with the right RPC + bytes and decodes whatever the
  engine returns.
* ``EngineClient.call`` exceptions bubble unchanged (the route
  handler's :func:`map_engine_client_error` is responsible for
  translating them to the error envelope).
* ``EngineBatch.shared_inputs`` carries the ``curve_set_id``
  keying field — the FB encode is independent of that
  field's value (the canonical curve is always emitted), but the
  field travels in the request graph regardless.
"""

from __future__ import annotations

import dataclasses
import uuid
from collections.abc import Sequence
from datetime import date

import flatbuffers
import pytest

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client._generated.quantra.DepositHelper import DepositHelper
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.enums.PayReceive import PayReceive
from quantra_common.engine_client._generated.quantra.enums.SwapFlowKind import SwapFlowKind
from quantra_common.engine_client._generated.quantra.FixedCoupons import FixedCoupons
from quantra_common.engine_client._generated.quantra.IborCoupons import IborCoupons
from quantra_common.engine_client._generated.quantra.Point import Point
from quantra_common.engine_client._generated.quantra.PriceVanillaSwapRequest import (
    PriceVanillaSwapRequest,
)
from quantra_common.engine_client._generated.quantra.PriceVanillaSwapResponse import (
    PriceVanillaSwapResponseT,
)
from quantra_common.engine_client._generated.quantra.SwapCoupons import SwapCoupons
from quantra_common.engine_client._generated.quantra.SwapLeg import SwapLeg
from quantra_common.engine_client._generated.quantra.SwapLegFlow import SwapLegFlowT
from quantra_common.engine_client._generated.quantra.SwapLegResult import SwapLegResultT
from quantra_common.engine_client._generated.quantra.VanillaSwapResponse import (
    VanillaSwapResponseT,
)
from quantra_orchestrator.engine.errors import EngineMissingFixingError
from quantra_orchestrator.pricing._trade_fields import InvalidTradeFieldError
from quantra_orchestrator.pricing._translator import (
    CurveRole,
    ResolvedMarketData,
    resolved_curve_id,
)
from quantra_orchestrator.pricing.concurrency import EngineBatch
from quantra_orchestrator.pricing.swap_ir.engine_io import (
    SWAP_IR_ENGINE_RPC,
    build_swap_ir_request,
    decode_swap_ir_response,
    price_swap_ir_batch,
)
from quantra_orchestrator.pricing.swap_ir.errors import (
    SwapIrCurveResolutionFailedError,
    SwapIrMissingTradeFieldsError,
    SwapIrQuoteResolutionFailedError,
)
from quantra_orchestrator.pricing.swap_ir.models import (
    IrSwapResult,
    IrSwapTrade,
    ResolvedCurve,
    ResolvedIndex,
    ResolvedQuoteValue,
    SwapFlow,
)


def _deposit_point(
    *, quote_id: str | None = "USD.IRS.1Y", rate: float | None = None
) -> dict[str, object]:
    """A wrapped DepositHelper curve point (quote-substituted or inline)."""

    point: dict[str, object] = {
        "tenor": {"n": 1, "unit": "Years"},
        "fixing_days": 2,
        "calendar": "TARGET",
        "business_day_convention": "ModifiedFollowing",
        "day_counter": "Actual365Fixed",
    }
    if quote_id is not None:
        point["quote_id"] = quote_id
    if rate is not None:
        point["rate"] = rate
    return {
        "point_type": "DepositHelper",
        "fixing_days": 2,
        "calendar": "TARGET",
        "day_counter": "Actual360",
        "point": point,
    }


def _resolved_curve(
    curve_id: uuid.UUID,
    *,
    points: list[dict[str, object]] | None = None,
    name: str = "USD-OIS",
) -> ResolvedCurve:
    return ResolvedCurve(
        id=curve_id,
        name=name,
        currency="USD",
        day_counter="Actual360",
        reference_date=date(2026, 5, 13),
        points=points if points is not None else [_deposit_point()],
        body={"interpolator": "LogLinear"},
    )


def _quote(canonical_id: str = "USD.IRS.1Y", value: float = 0.0425) -> ResolvedQuoteValue:
    return ResolvedQuoteValue(canonical_id=canonical_id, as_of=date(2026, 5, 13), value=value)


def _resolved(
    *,
    curves: list[ResolvedCurve] | None = None,
    quotes: list[ResolvedQuoteValue] | None = None,
    as_of: str = "2026-05-13",
) -> ResolvedMarketData:
    """Default: one resolved curve with one quote-substituted deposit helper."""

    if curves is None:
        curves = [_resolved_curve(uuid.uuid4())]
    if quotes is None:
        quotes = [_quote()]
    return ResolvedMarketData(
        as_of=as_of, curves=tuple(curves), quotes=tuple(quotes), index=_euribor_6m()
    )


def _euribor_6m() -> ResolvedIndex:
    """Euribor 6M stated in full (the float index is required)."""

    return ResolvedIndex(
        id=None,
        name="EURIBOR_6M",
        kind="Ibor",
        currency="EUR",
        calendar="TARGET",
        day_counter="Actual360",
        body={"tenor": {"n": 6, "unit": "Months"}, "fixing_days": 2},
    )


def _trade(name: str = "t-1", **swap_kwargs: object) -> IrSwapTrade:
    # Explicit economics — the wire layer no longer supplies silent
    # defaults (422 ``swap_ir_missing_trade_fields`` otherwise). Values
    # match the historical fixture defaults so golden bytes are unchanged.
    body: dict[str, object] = {
        "notional": 1_000_000.0,
        "fixed_rate": 0.035,
        # Forward-start relative to the fixture as_of (2026-05-13) so the
        # seasoned-swap pre-flight does not fire.
        "effective_date": "2026-06-15",
        "termination_date": "2031-06-15",
        "swap_type": "Payer",
        "fixed_leg": {"day_counter": "Thirty360", "schedule": {"frequency": "Annual"}},
    }
    body.update(swap_kwargs)
    return IrSwapTrade(swap_id=None, name=name, swap=body)


def _fixed_coupons(leg: SwapLeg) -> FixedCoupons:
    """Read the ``FixedCoupons`` member of a leg's ``coupons`` union."""

    assert leg.CouponsType() == SwapCoupons.FixedCoupons
    table = leg.Coupons()
    assert table is not None
    coupons = FixedCoupons()
    coupons.Init(table.Bytes, table.Pos)
    return coupons


def _ibor_coupons(leg: SwapLeg) -> IborCoupons:
    """Read the ``IborCoupons`` member of a leg's ``coupons`` union."""

    assert leg.CouponsType() == SwapCoupons.IborCoupons
    table = leg.Coupons()
    assert table is not None
    coupons = IborCoupons()
    coupons.Init(table.Bytes, table.Pos)
    return coupons


def _leg_result(npv: float, flows: list[SwapLegFlowT] | None = None) -> SwapLegResultT:
    """One ``SwapLegResult`` (engine >= 0.10.0 ``legs[]`` entry)."""

    leg = SwapLegResultT()
    leg.npv = npv
    leg.npvReporting = npv
    leg.flows = flows or []
    return leg


def _make_response_bytes(npvs: list[float], *, fair_rate: float | None = 0.03) -> bytes:
    """Synthesize a ``PriceVanillaSwapResponse`` flatbuffer with given NPVs.

    Used by the decode unit tests so they don't depend on a live
    engine — pack a ``PriceVanillaSwapResponseT`` with one
    ``VanillaSwapResponse`` per NPV and finish the buffer.
    """

    response = PriceVanillaSwapResponseT()
    response.swaps = []
    for npv in npvs:
        s = VanillaSwapResponseT()
        s.npv = npv
        # ``= null`` optionals on the engine: ``None`` leaves the field absent.
        s.fairRate = fair_rate
        s.fairSpread = 0.0
        s.legs = [_leg_result(npv * 0.5), _leg_result(npv * 0.5)]
        response.swaps.append(s)
    builder = flatbuffers.Builder(256)
    builder.Finish(response.Pack(builder))
    return bytes(builder.Output())


def _flow(**fields: object) -> SwapLegFlowT:
    """Build one ``SwapLegFlowT`` from keyword overrides of its FB fields."""

    flow = SwapLegFlowT()
    for key, value in fields.items():
        setattr(flow, key, value)
    return flow


def _make_response_bytes_with_flows() -> bytes:
    """Synthesize a one-swap ``PriceVanillaSwapResponse`` carrying per-leg flows.

    Two fixed-leg coupons + two floating-leg coupons, mirroring what a live
    engine emits when the request set ``include_flows``. Used to pin the
    decode -> :class:`SwapFlow` mapping without a live engine.
    """

    s = VanillaSwapResponseT()
    s.npv = 1000.0
    s.fairRate = 0.025
    fixed_flows = [
        _flow(
            paymentDate="2027-02-11",
            accrualStartDate="2026-02-11",
            accrualEndDate="2027-02-11",
            amount=-250000.0,
            accrualYearFraction=1.0,
            discount=0.98,
            presentValue=-245000.0,
            rate=0.025,
            kind=SwapFlowKind.Coupon,
        ),
        _flow(
            paymentDate="2028-02-11",
            accrualStartDate="2027-02-11",
            accrualEndDate="2028-02-11",
            amount=-250000.0,
            discount=0.96,
            presentValue=-240000.0,
            rate=0.025,
            kind=SwapFlowKind.Coupon,
        ),
    ]
    floating_flows = [
        _flow(
            paymentDate="2026-08-11",
            accrualStartDate="2026-02-11",
            accrualEndDate="2026-08-11",
            amount=130000.0,
            accrualYearFraction=0.5,
            discount=0.99,
            presentValue=128700.0,
            fixingDate="2026-02-09",
            indexFixing=0.026,
            rate=0.026,
        ),
        _flow(
            paymentDate="2027-02-11",
            accrualStartDate="2026-08-11",
            accrualEndDate="2027-02-11",
            amount=135000.0,
            discount=0.98,
            presentValue=132300.0,
            fixingDate="2026-08-09",
            indexFixing=0.027,
            rate=0.027,
            kind=SwapFlowKind.Coupon,
        ),
    ]
    s.legs = [_leg_result(-500.0, fixed_flows), _leg_result(1500.0, floating_flows)]
    response = PriceVanillaSwapResponseT()
    response.swaps = [s]
    builder = flatbuffers.Builder(1024)
    builder.Finish(response.Pack(builder))
    return bytes(builder.Output())


class _FakeEngine(EngineClient):
    """Captures one ``call(rpc, request_bytes)`` and returns canned bytes."""

    def __init__(self, response: bytes | None = None) -> None:
        self.calls: list[tuple[EngineRpc, bytes]] = []
        self._response = response
        self._exception: BaseException | None = None

    def set_exception(self, exc: BaseException) -> None:
        self._exception = exc

    async def call(self, rpc: EngineRpc, request_bytes: bytes) -> bytes:
        self.calls.append((rpc, request_bytes))
        if self._exception is not None:
            raise self._exception
        if self._response is None:
            msg = "_FakeEngine: no response configured"
            raise AssertionError(msg)
        return self._response

    async def close(self) -> None:
        return None


def test_swap_ir_engine_rpc_is_vanilla_swap() -> None:
    """The plan's placeholder ``PRICE_SWAP_IR`` resolves to ``PRICE_VANILLA_SWAP``.

    Engine's RPC enum has no separate IR-swap entry; the vanilla
    swap RPC handles the product. Pinned in a test so a future
    refactor that adds a new enum entry doesn't silently re-target
    the orchestrator.
    """

    assert SWAP_IR_ENGINE_RPC is EngineRpc.PRICE_VANILLA_SWAP


def test_build_request_emits_a_parseable_flatbuffer() -> None:
    """Output is a valid ``PriceVanillaSwapRequest`` flatbuffer.

    Round-trips through :class:`PriceVanillaSwapRequest.GetRootAs`. The
    ``as_of`` now comes from the resolved bundle, not ``shared_inputs``.
    """

    trades = [_trade("a"), _trade("b")]

    raw = build_swap_ir_request(trades, resolved=_resolved())

    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    assert request.SwapsLength() == 2
    pricing = request.Pricing()
    assert pricing is not None
    assert pricing.AsOfDate() == b"2026-05-13"


def test_build_request_carries_the_resolved_curve_in_pricing() -> None:
    """The request curve is the *resolved* one: real id, supplied rate.

    The faithful translator replaces the old canonical
    ``discount`` / flat-3 % fixture: the encoded curve carries the resolved
    ``app.curves`` UUID as its id and the deposit helper carries the supplied
    quote value (0.0425), with the ``quote_id`` dropped server-side.
    """

    curve_id = uuid.uuid4()
    resolved = _resolved(
        curves=[_resolved_curve(curve_id, points=[_deposit_point(quote_id="USD.IRS.1Y")])],
        quotes=[_quote("USD.IRS.1Y", 0.0425)],
    )

    raw = build_swap_ir_request([_trade()], resolved=resolved)

    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    pricing = request.Pricing()
    assert pricing is not None
    rates = pricing.Rates()
    assert rates is not None
    assert rates.CurvesLength() == 1
    curve = rates.Curves(0)
    assert curve is not None
    # Resolved entity id, not the canonical "discount" string.
    assert curve.Id() == str(curve_id).encode()
    assert curve.ReferenceDate() == b"2026-05-13"

    # Decode the helper point via the read API and assert the supplied rate
    # reached the bytes (not the canonical 0.03) and the quote id is gone.
    assert curve.PointsLength() == 1
    wrapper = curve.Points(0)
    assert wrapper.PointType() == Point.DepositHelper
    table = wrapper.Point()
    deposit = DepositHelper()
    deposit.Init(table.Bytes, table.Pos)
    assert deposit.Rate() == pytest.approx(0.0425)
    assert not deposit.QuoteId()  # None / b"" — never leaks to the engine


def test_build_request_substitutes_inline_rate_without_a_quote_id() -> None:
    """An inline ``rate`` (no quote_id) is carried through verbatim."""

    curve_id = uuid.uuid4()
    resolved = _resolved(
        curves=[_resolved_curve(curve_id, points=[_deposit_point(quote_id=None, rate=0.051)])],
        quotes=[],
    )

    raw = build_swap_ir_request([_trade()], resolved=resolved)

    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    curve = request.Pricing().Rates().Curves(0)
    table = curve.Points(0).Point()
    deposit = DepositHelper()
    deposit.Init(table.Bytes, table.Pos)
    assert deposit.Rate() == pytest.approx(0.051)


def test_build_request_missing_quote_raises_swap_ir_quote_resolution_failed() -> None:
    """A quote_id with no resolved value → ``swap_ir_quote_resolution_failed`` (422)."""

    resolved = _resolved(
        curves=[_resolved_curve(uuid.uuid4(), points=[_deposit_point(quote_id="USD.IRS.1Y")])],
        quotes=[],  # nothing resolves
    )
    with pytest.raises(SwapIrQuoteResolutionFailedError) as excinfo:
        build_swap_ir_request([_trade()], resolved=resolved)
    assert excinfo.value.status_code == 422
    assert excinfo.value.code == "swap_ir_quote_resolution_failed"


def test_build_request_seasoned_swap_raises_missing_required_fixing() -> None:
    """A seasoned swap on an index without fixings → ``missing_required_fixing``.

    The floating leg's first period has started, so its rate can only come
    from the index's historical fixings; none are supplied, so the request is
    refused before the engine round-trip with the index named and the fix
    (``fixings`` on the index) in the message.
    """

    resolved = _resolved(as_of="2025-01-15")
    trade = _trade(effective_date="2024-07-15", termination_date="2029-07-15")
    with pytest.raises(EngineMissingFixingError) as excinfo:
        build_swap_ir_request([trade], resolved=resolved)
    assert excinfo.value.status_code == 422
    assert excinfo.value.code == "missing_required_fixing"
    entry = excinfo.value.details[0]
    assert entry["index"] == "EURIBOR_6M"
    assert "2025-01-15" in entry["engine_detail"]
    assert "2024-07-15" in entry["engine_detail"]
    assert "fixings" in excinfo.value.detail


def test_build_request_seasoned_swap_with_fixings_reaches_the_engine() -> None:
    """With fixings on the index the request is built and the fixings are on the wire."""

    index = _euribor_6m().model_copy(
        update={
            "body": {
                "tenor": {"n": 6, "unit": "Months"},
                "fixing_days": 2,
                "fixings": [{"date": "2024-07-11", "value": 0.0371}],
            }
        }
    )
    resolved = ResolvedMarketData(
        as_of="2025-01-15",
        curves=(_resolved_curve(uuid.uuid4()),),
        quotes=(_quote(),),
        index=index,
    )
    trade = _trade(effective_date="2024-07-15", termination_date="2029-07-15")
    raw = build_swap_ir_request([trade], resolved=resolved)
    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    registered = request.Pricing().Rates().Indices(0)
    assert registered.Id() == b"EURIBOR_6M"
    assert registered.FixingsLength() == 1
    assert registered.Fixings(0).Value() == pytest.approx(0.0371)


def test_build_request_forward_start_swap_does_not_preflight_fixing() -> None:
    """An explicit effective ON/AFTER as_of is a forward/spot start → no pre-flight.

    Being conservative: only a strictly-past period is flagged, so a swap the
    engine could actually price is never blocked.
    """

    resolved = _resolved(as_of="2025-01-15")
    trade = _trade(effective_date="2025-06-15", termination_date="2030-06-15")
    # Builds fine (no EngineMissingFixingError); returns a parseable buffer.
    raw = build_swap_ir_request([trade], resolved=resolved)
    assert PriceVanillaSwapRequest.GetRootAs(raw, 0).SwapsLength() == 1


def test_build_request_rejects_missing_required_fields() -> None:
    """A missing rate/notional/schedule is a typed 422, never a fixture-default swap."""

    trade = IrSwapTrade(swap_id=None, name="t-1", swap={"swap_type": "Payer"})
    with pytest.raises(SwapIrMissingTradeFieldsError) as exc_info:
        build_swap_ir_request([trade], resolved=_resolved())
    exc = exc_info.value
    assert exc.status_code == 422
    assert exc.code == "swap_ir_missing_trade_fields"
    missing = {d["field"] for d in exc.details or []}
    assert missing == {"notional", "fixed_rate", "effective_date", "termination_date"}


def test_build_request_unknown_helper_kind_raises_curve_resolution_failed() -> None:
    """An unmapped ``point_type`` rejects → ``swap_ir_curve_resolution_failed`` (422)."""

    bad_point: dict[str, object] = {
        "point_type": "WidgetHelper",
        "point": {"quote_id": "USD.IRS.1Y"},
    }
    resolved = _resolved(
        curves=[_resolved_curve(uuid.uuid4(), points=[bad_point])],
        quotes=[_quote()],
    )
    with pytest.raises(SwapIrCurveResolutionFailedError) as excinfo:
        build_swap_ir_request([_trade()], resolved=resolved)
    assert excinfo.value.status_code == 422
    assert excinfo.value.code == "swap_ir_curve_resolution_failed"


def test_build_request_per_trade_refs_carry_resolved_ids() -> None:
    """Per-trade discount/forwarding refs equal the resolved curve ids."""

    discount_id = uuid.uuid4()
    forwarding_id = uuid.uuid4()
    resolved = _resolved(
        curves=[
            _resolved_curve(discount_id, points=[_deposit_point(quote_id="USD.IRS.1Y")]),
            _resolved_curve(
                forwarding_id,
                name="USD-FWD",
                points=[_deposit_point(quote_id="USD.IRS.1Y")],
            ),
        ],
        quotes=[_quote("USD.IRS.1Y", 0.0425)],
    )

    raw = build_swap_ir_request([_trade()], resolved=resolved)
    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    swap = request.Swaps(0)
    # Engine >= 0.10.0: the curves live on the legs — the discounting curve on
    # BOTH, the forwarding curve on the floating leg only (rejected on fixed).
    fixed_leg = swap.VanillaSwap().FixedLeg()
    floating_leg = swap.VanillaSwap().FloatingLeg()
    assert fixed_leg.DiscountingCurve() == str(discount_id).encode()
    assert floating_leg.DiscountingCurve() == str(discount_id).encode()
    assert floating_leg.ForwardingCurve() == str(forwarding_id).encode()
    assert fixed_leg.ForwardingCurve() is None
    # The float leg references the interim default forwarding index, never a
    # canonical curve id.
    assert _ibor_coupons(floating_leg).Index().Id() == b"EURIBOR_6M"


def _resolved_index(n: int, unit: str = "Months") -> ResolvedIndex:
    """A resolved float-leg index at the given tenor (pure config, not MD)."""

    return ResolvedIndex(
        id=None,
        name="TEST-IBOR",
        kind="IborIndex",
        currency="EUR",
        calendar="TARGET",
        day_counter="Actual360",
        body={"tenor": {"n": n, "unit": unit}, "fixing_days": 2},
    )


def _float_frequency(resolved: ResolvedMarketData) -> int:
    """Encode a swap with ``resolved`` and read back its float-leg frequency."""

    raw = build_swap_ir_request([_trade()], resolved=resolved)
    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    return int(request.Swaps(0).VanillaSwap().FloatingLeg().Schedule().Frequency())


@pytest.mark.parametrize(
    ("n", "unit", "expected"),
    [
        (3, "Months", Frequency.Quarterly),
        (6, "Months", Frequency.Semiannual),
        (1, "Months", Frequency.Monthly),
        (1, "Years", Frequency.Annual),
        (12, "Months", Frequency.Annual),
    ],
)
def test_float_leg_frequency_follows_index_tenor(n: int, unit: str, expected: int) -> None:
    """the float coupon schedule frequency is derived from the index tenor.

    A 3M index must pay quarterly float coupons, a 6M index semi-annually, etc.
    Previously the frequency was hardcoded ``Semiannual`` so the index tenor was
    invisible to the engine (a 3M index still priced with semi-annual float
    coupons — wrong on any multi-curve setup).
    """

    resolved = ResolvedMarketData(
        as_of="2026-05-13",
        curves=(_resolved_curve(uuid.uuid4()),),
        quotes=(_quote(),),
        index=_resolved_index(n, unit),
    )
    assert _float_frequency(resolved) == expected


def test_no_float_index_is_rejected() -> None:
    """No resolved index → 422; there is no placeholder Euribor-6M index."""

    resolved = ResolvedMarketData(
        as_of="2026-05-13", curves=(_resolved_curve(uuid.uuid4()),), quotes=(_quote(),)
    )
    with pytest.raises(SwapIrCurveResolutionFailedError):
        build_swap_ir_request([_trade()], resolved=resolved)


def test_float_leg_frequency_required_for_uncleanly_divisible_tenor() -> None:
    """A tenor with no exact frequency (5M) needs the floating frequency stated."""

    resolved = ResolvedMarketData(
        as_of="2026-05-13",
        curves=(_resolved_curve(uuid.uuid4()),),
        quotes=(_quote(),),
        index=_resolved_index(5, "Months"),
    )
    with pytest.raises(InvalidTradeFieldError):
        _float_frequency(resolved)
    stated = _trade(floating_leg={"schedule": {"frequency": "Monthly"}})
    raw = build_swap_ir_request([stated], resolved=resolved)
    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    freq = request.Swaps(0).VanillaSwap().FloatingLeg().Schedule().Frequency()
    assert freq == Frequency.Monthly


def test_build_request_honors_per_trade_overrides() -> None:
    """``trade.swap`` keys override per-leg defaults; canonical pricing stays."""

    trade = _trade(
        "custom",
        notional=2_000_000.0,
        fixed_rate=0.04,
        swap_type="Receiver",
        effective_date="2030-01-15",
        termination_date="2035-01-15",
    )
    raw = build_swap_ir_request([trade], resolved=_resolved())
    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    swap = request.Swaps(0)
    assert swap is not None
    vs = swap.VanillaSwap()
    assert vs is not None
    # ``Receiver`` = the party receives the fixed leg and pays the floating leg.
    fl = vs.FixedLeg()
    assert fl is not None
    assert fl.PayReceive() == PayReceive.Receive
    assert vs.FloatingLeg().PayReceive() == PayReceive.Pay
    assert fl.Notional() == pytest.approx(2_000_000.0)
    assert _fixed_coupons(fl).Rate() == pytest.approx(0.04)
    fl_sched = fl.Schedule()
    assert fl_sched is not None
    assert fl_sched.EffectiveDate() == b"2030-01-15"
    assert fl_sched.TerminationDate() == b"2035-01-15"


def test_decode_response_round_trips_a_one_trade_payload() -> None:
    body = _make_response_bytes([12345.5])
    decoded = decode_swap_ir_response(body, expected_count=1)
    assert len(decoded) == 1
    assert isinstance(decoded[0], IrSwapResult)
    assert decoded[0].npv == pytest.approx(12345.5)
    # Per-leg roles always present and ordered fixed-then-floating.
    assert [entry["role"] for entry in decoded[0].leg_npvs] == ["fixed", "floating"]
    assert "fair_rate" in decoded[0].extras


def test_decode_response_round_trips_multi_trade_payload_in_order() -> None:
    body = _make_response_bytes([1.0, 2.0, 3.0])
    decoded = decode_swap_ir_response(body, expected_count=3)
    assert [r.npv for r in decoded] == [pytest.approx(1.0), pytest.approx(2.0), pytest.approx(3.0)]


def test_decode_response_rejects_empty_body() -> None:
    with pytest.raises(ValueError, match="empty engine response"):
        decode_swap_ir_response(b"", expected_count=1)


def test_decode_response_rejects_malformed_root() -> None:
    """A buffer that is not a ``PriceVanillaSwapResponse`` flatbuffer is rejected."""

    with pytest.raises(ValueError, match=r"malformed engine response|expected "):
        decode_swap_ir_response(b"this-is-not-a-flatbuffer", expected_count=1)


def test_decode_response_rejects_count_mismatch() -> None:
    body = _make_response_bytes([1.0, 2.0])
    with pytest.raises(ValueError, match="returned 2 result\\(s\\), expected 3"):
        decode_swap_ir_response(body, expected_count=3)


async def test_price_swap_ir_batch_round_trip() -> None:
    body = _make_response_bytes([42.0])
    engine = _FakeEngine(response=body)
    batch: EngineBatch[IrSwapTrade] = EngineBatch(
        trades=(_trade("a"),),
        shared_inputs={"as_of": "2026-05-13"},
    )

    results: Sequence[IrSwapResult] = await price_swap_ir_batch(engine, batch, resolved=_resolved())

    assert len(engine.calls) == 1
    rpc, request_bytes = engine.calls[0]
    assert rpc is EngineRpc.PRICE_VANILLA_SWAP
    # The bytes round-trip into a valid PriceVanillaSwapRequest.
    parsed = PriceVanillaSwapRequest.GetRootAs(request_bytes, 0)
    assert parsed.SwapsLength() == 1
    assert len(results) == 1
    assert results[0].npv == pytest.approx(42.0)


async def test_price_swap_ir_batch_propagates_engine_exceptions() -> None:
    engine = _FakeEngine()
    engine.set_exception(NotImplementedError("stub backend"))
    batch: EngineBatch[IrSwapTrade] = EngineBatch(trades=(_trade(),), shared_inputs={})

    with pytest.raises(NotImplementedError, match="stub backend"):
        await price_swap_ir_batch(engine, batch, resolved=_resolved())


# ---------------------------------------------------------------------------
# Bytes-unchanged regression (role-split + index resolution is a pure
# refactor for the EUR-6M fixture). Golden bytes captured from the previous
# swap_ir request path; any drift fails here.
# ---------------------------------------------------------------------------

# golden = the canonical engine-0.11.0 wire (the compose engine pin), captured
# from the v0.11.0-tag bindings: the 0.10.0 ``SwapLeg`` model (pay_receive /
# currency / coupons union / curves on the legs; no ``swap_type`` and no curve
# ids on the ``PriceVanillaSwap`` wrapper). 7-product NPV parity vs the
# engine-0.6.0 baseline was checked against a running engine at the pin
# bump. See
# ``test_swap_ir_wire_forces_schedule_conventions`` for the presence assertions
# and the decode-back block in the golden test for the leg contents.
# Re-captured for engine 0.17.5: every request root now carries `price_only` (written
# false by ForceDefaults); decoded, the request is otherwise identical to the 0.17.3 bytes.
_SWAP_IR_GOLDEN_HEX = (
    "14000000000000000c0010000c000800070006000c00000000000001080000003c0200000100000004000000"
    "1affffff0c00000008000e000800040008000000280000004801000000001e002c002b002400180000001400"
    "130012000000000011000c00080004001e00000028000000500000008400000000020200b400000000000000"
    "80842e4100000000dc000000000000012400000032323232323232322d323232322d323232322d323232322d"
    "323232323232323232323232000000002400000031313131313131312d313131312d313131312d313131312d"
    "313131313131313131313131000000000c001a0014000800000007000c000000000000000000000000000000"
    "000000000c000000000006000800040006000000040000000a00000045555249424f525f364d000040ffffff"
    "000000000202020b0c00000018000000000000200a000000323033312d30362d313500000a00000032303236"
    "2d30362d3135000003000000455552001c002800270020001400000010000f000e00000000000d0008000400"
    "1c00000024000000500000000001020e680000000000000080842e4100000000900000000000000024000000"
    "31313131313131312d313131312d313131312d313131312d313131313131313131313131000006000c000400"
    "06000000ec51b81e85eba13f14001800170010000c000b000a00090008000700140000000000000002020200"
    "0c00000018000000000000200a000000323033312d30362d313500000a000000323032362d30362d31350000"
    "030000004555520000001600140010000c000000080000000000000000000400160000001c0000002c000000"
    "08020000140200000c000a0009000800070006000c0000000000000000000a000c000800000004000a000000"
    "080000005c01000002000000b00000000400000068ffffff100000001c000000000004005c0000000a000000"
    "323032362d30352d31330000010000000400000058ffffff18000000000000011000180010000c0008000700"
    "060005001000000000010220020000000c0000006abc74931804a63fccfeffff000000080100000024000000"
    "32323232323232322d323232322d323232322d323232322d3232323232323232323232320000000010001400"
    "10000f000e000d000800040010000000100000001c00000000000400680000000a000000323032362d30352d"
    "31330000010000000c00000008000c000b00040008000000180000000000000110001c0010000c0008000700"
    "0600050010000000000102200200000010000000c3f5285c8fc2a53f0000000080ffffff0000000801000000"
    "2400000031313131313131312d313131312d313131312d313131312d31313131313131313131313100000000"
    "010000001c000000180020001c001800170010000c000b000a00090008000400180000001c00000000000220"
    "0200000020000000000000002400000030000000030000004555520008000c00080007000800000000000005"
    "060000000a00000045555249424f525f364d00000a00000045555249424f525f364d00000a00000032303236"
    "2d30352d313300000a000000323032362d30352d31330000"
)


def test_build_request_bytes_are_stable() -> None:
    """A EUR swap on Euribor 6M produces stable engine bytes.

    Regression guard for the encoder: any change to the bytes must be a
    deliberate one. Re-captured when the placeholder index was removed (the
    index is now stated and registered under its own id, ``EURIBOR_6M``).
    """

    discount_id = uuid.UUID("11111111-1111-1111-1111-111111111111")
    forwarding_id = uuid.UUID("22222222-2222-2222-2222-222222222222")
    discount = _resolved_curve(
        discount_id, name="USD-DISC", points=[_deposit_point(quote_id=None, rate=0.0425)]
    )
    forwarding = _resolved_curve(
        forwarding_id, name="USD-FWD", points=[_deposit_point(quote_id=None, rate=0.0430)]
    )
    resolved = ResolvedMarketData(
        as_of="2026-05-13",
        curves=(discount, forwarding),
        quotes=(),
        curve_roles={
            CurveRole.DISCOUNT: resolved_curve_id(discount),
            CurveRole.FORWARDING: resolved_curve_id(forwarding),
        },
        index=_euribor_6m(),
    )
    trade = IrSwapTrade(
        swap_id=None,
        name="t-1",
        swap={
            "notional": 1_000_000.0,
            "fixed_rate": 0.035,
            "effective_date": "2026-06-15",
            "termination_date": "2031-06-15",
            "swap_type": "Payer",
            "fixed_leg": {"day_counter": "Thirty360", "schedule": {"frequency": "Annual"}},
        },
    )
    raw = build_swap_ir_request([trade], resolved=resolved)
    assert raw.hex() == _SWAP_IR_GOLDEN_HEX

    # Decode the golden bytes back and assert the intended SwapLeg contents,
    # so the golden pins the MAPPING (not just the bytes): Payer = pay fixed /
    # receive floating; currency = the default forwarding index's EUR on both
    # legs; FixedCoupons{rate} / IborCoupons{index, spread 0}; the discounting
    # curve on both legs, the forwarding curve on the floating leg only.
    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    swap = request.Swaps(0)
    assert swap is not None
    vs = swap.VanillaSwap()
    fixed_leg = vs.FixedLeg()
    floating_leg = vs.FloatingLeg()
    assert fixed_leg.PayReceive() == PayReceive.Pay
    assert floating_leg.PayReceive() == PayReceive.Receive
    assert fixed_leg.Currency() == b"EUR"
    assert floating_leg.Currency() == b"EUR"
    assert fixed_leg.Notional() == pytest.approx(1_000_000.0)
    assert floating_leg.Notional() == pytest.approx(1_000_000.0)
    assert _fixed_coupons(fixed_leg).Rate() == pytest.approx(0.035)
    ibor = _ibor_coupons(floating_leg)
    assert ibor.Index().Id() == b"EURIBOR_6M"
    assert ibor.Spread() == pytest.approx(0.0)
    assert ibor.FixingDays() is None  # absent = the index's own fixing days
    assert fixed_leg.DiscountingCurve() == str(discount_id).encode()
    assert floating_leg.DiscountingCurve() == str(discount_id).encode()
    assert floating_leg.ForwardingCurve() == str(forwarding_id).encode()
    assert fixed_leg.ForwardingCurve() is None
    assert fixed_leg.InitialExchange() is None  # absent = false on this endpoint
    assert fixed_leg.FinalExchange() is None


# Schedule vtable field offsets (from the generated ``Schedule`` reader): a
# non-zero table offset means the field is physically PRESENT on the wire, as
# opposed to the reader's default-0 return for an absent field.
_SCHED_OFFSET_FREQUENCY = 10
_SCHED_OFFSET_CONVENTION = 12
_SCHED_OFFSET_TERMINATION_CONVENTION = 14
_SCHED_OFFSET_DATE_GENERATION_RULE = 16


def test_swap_ir_wire_forces_schedule_conventions() -> None:
    """the encoded wire physically carries every zero-default schedule enum.

    Engine 0.2.0 rejects an OMITTED ``Schedule.frequency`` /``convention`` /
    ``termination_date_convention`` /``date_generation_rule`` (presence-based
    wire). ``Frequency.Annual == 0`` and ``BusinessDayConvention`` /
    ``DateGenerationRule`` members the swap uses are also 0, so without
    ``builder.ForceDefaults(True)`` FlatBuffers would drop them. Assert directly
    on the vtable that each is present (table offset!= 0) — the reader's plain
    accessor returns 0 for BOTH absent and present-zero, so only the offset
    distinguishes them.

    NOTE (task): a hermetic test cannot prove the wire *contract* — it only
    proves the orchestrator emits these bytes. That the engine reads them as the
    intended conventions (identical NPV on 0.1.1 and 0.2.0) is proven by the
    live A/B, not here.
    """

    discount_id = uuid.UUID("11111111-1111-1111-1111-111111111111")
    discount = _resolved_curve(
        discount_id, name="USD-DISC", points=[_deposit_point(quote_id=None, rate=0.0425)]
    )
    resolved = ResolvedMarketData(
        as_of="2026-05-13",
        curves=(discount,),
        quotes=(),
        curve_roles={CurveRole.DISCOUNT: resolved_curve_id(discount)},
        index=_euribor_6m(),
    )
    trade = IrSwapTrade(
        swap_id=None,
        name="t-1",
        swap={
            "notional": 1_000_000.0,
            "fixed_rate": 0.035,
            "effective_date": "2026-06-15",
            "termination_date": "2031-06-15",
            "swap_type": "Payer",
            "fixed_leg": {"day_counter": "Thirty360", "schedule": {"frequency": "Annual"}},
        },
    )
    raw = build_swap_ir_request([trade], resolved=resolved)

    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    swap = request.Swaps(0)
    assert swap is not None
    for leg in (swap.VanillaSwap().FixedLeg(), swap.VanillaSwap().FloatingLeg()):
        schedule = leg.Schedule()
        tab = schedule._tab  # vtable presence check is the whole point
        assert tab.Offset(_SCHED_OFFSET_FREQUENCY) != 0, "frequency missing on wire"
        assert tab.Offset(_SCHED_OFFSET_CONVENTION) != 0, "convention missing on wire"
        assert tab.Offset(_SCHED_OFFSET_TERMINATION_CONVENTION) != 0, (
            "termination_date_convention missing on wire"
        )
        assert tab.Offset(_SCHED_OFFSET_DATE_GENERATION_RULE) != 0, (
            "date_generation_rule missing on wire"
        )
    # And the values decode to the intended conventions (Annual fixed leg).
    assert swap.VanillaSwap().FixedLeg().Schedule().Frequency() == Frequency.Annual


# ---------------------------------------------------------------------------
# Per-period cashflows (flows): request flag + decode mapping
# ---------------------------------------------------------------------------


def test_build_request_sets_include_flows() -> None:
    """``build_swap_ir_request`` flips ``include_flows`` on so the engine emits flows."""

    raw = build_swap_ir_request([_trade()], resolved=_resolved())
    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    assert request.IncludeFlows() is True


def test_build_request_can_skip_flows() -> None:
    """``include_flows: false`` on the request asks the engine for no flows."""

    resolved = dataclasses.replace(_resolved(), include_flows=False)
    raw = build_swap_ir_request([_trade()], resolved=resolved)
    request = PriceVanillaSwapRequest.GetRootAs(raw, 0)
    assert request.IncludeFlows() is False


def test_decode_response_maps_per_leg_flows() -> None:
    """``decode_swap_ir_response`` maps both flow vectors into typed ``SwapFlow``s."""

    decoded = decode_swap_ir_response(_make_response_bytes_with_flows(), expected_count=1)
    assert len(decoded) == 1
    result = decoded[0]

    assert len(result.fixed_leg_flows) == 2
    assert len(result.floating_leg_flows) == 2

    first_fixed = result.fixed_leg_flows[0]
    assert isinstance(first_fixed, SwapFlow)
    assert first_fixed.payment_date == "2027-02-11"
    assert first_fixed.accrual_start_date == "2026-02-11"
    assert first_fixed.accrual_end_date == "2027-02-11"
    assert first_fixed.amount == pytest.approx(-250000.0)
    assert first_fixed.discount == pytest.approx(0.98)
    assert first_fixed.present_value == pytest.approx(-245000.0)
    assert first_fixed.rate == pytest.approx(0.025)
    assert first_fixed.kind == "Coupon"

    first_float = result.floating_leg_flows[0]
    assert first_float.payment_date == "2026-08-11"
    assert first_float.fixing_date == "2026-02-09"
    assert first_float.index_fixing == pytest.approx(0.026)
    assert first_float.present_value == pytest.approx(128700.0)
    # Existing headline fields stay intact alongside the flows.
    assert result.npv == pytest.approx(1000.0)
    assert [e["role"] for e in result.leg_npvs] == ["fixed", "floating"]


def test_decode_response_fair_rate_absent_decodes_to_none() -> None:
    """``fair_rate`` is a ``= null`` optional since 0.10.0: absent -> ``None``, never ``0.0``."""

    decoded = decode_swap_ir_response(_make_response_bytes([1.0], fair_rate=None), expected_count=1)
    assert decoded[0].extras["fair_rate"] is None
    assert decoded[0].extras["fair_spread"] == pytest.approx(0.0)
    # The removed per-leg bps fields are no longer surfaced.
    assert "fixed_leg_bps" not in decoded[0].extras
    assert "floating_leg_bps" not in decoded[0].extras


def test_decode_response_without_flows_yields_empty_lists() -> None:
    """A response built without flows decodes to empty flow lists (back-compat)."""

    decoded = decode_swap_ir_response(_make_response_bytes([12345.5]), expected_count=1)
    assert decoded[0].fixed_leg_flows == []
    assert decoded[0].floating_leg_flows == []


def test_ir_swap_result_serializes_flows() -> None:
    """``IrSwapResult`` round-trips flows through JSON serialization."""

    result = decode_swap_ir_response(_make_response_bytes_with_flows(), expected_count=1)[0]
    dumped = result.model_dump(mode="json")
    assert len(dumped["fixed_leg_flows"]) == 2
    assert len(dumped["floating_leg_flows"]) == 2
    assert dumped["fixed_leg_flows"][0]["payment_date"] == "2027-02-11"
    assert dumped["floating_leg_flows"][0]["fixing_date"] == "2026-02-09"


async def test_price_swap_ir_batch_returns_flows() -> None:
    """The full batch path surfaces non-empty per-leg flows from the engine."""

    engine = _FakeEngine(response=_make_response_bytes_with_flows())
    batch: EngineBatch[IrSwapTrade] = EngineBatch(
        trades=(_trade("a"),),
        shared_inputs={"as_of": "2026-05-13"},
    )
    results = await price_swap_ir_batch(engine, batch, resolved=_resolved())
    assert len(results) == 1
    assert len(results[0].fixed_leg_flows) == 2
    assert len(results[0].floating_leg_flows) == 2
    # The request the batch sent asked for flows.
    _, request_bytes = engine.calls[0]
    assert PriceVanillaSwapRequest.GetRootAs(request_bytes, 0).IncludeFlows() is True
