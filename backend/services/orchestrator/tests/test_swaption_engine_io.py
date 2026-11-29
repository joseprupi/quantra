"""Unit tests for ``pricing/swaption/engine_io.py``.

The wire layer is a thin FB encoder + decoder around
``EngineClient.call``. These tests pin every contract a
downstream consumer (route handler / live engine) relies on:

* ``SWAPTION_ENGINE_RPC`` is exactly :attr:`EngineRpc.PRICE_SWAPTION`.
* ``build_swaption_request`` produces a valid ``PriceSwaptionRequest``
  flatbuffer whose ``Pricing`` context is the caller's *resolved* vol
  surface + swaption model: the encoded
  surface carries the supplied vol level (not the canonical 0.20) and
  the per-trade discount / forwarding / volatility / model references
  carry the resolved entity ids (no ``CANONICAL_*`` leak).
* a missing surface quote → ``swaption_quote_resolution_failed``;
  an unmapped surface kind → ``swaption_surface_resolution_failed``;
  an unmapped curve helper kind → ``swaption_curve_resolution_failed``.
* ``decode_swaption_response`` round-trips a synthesised
  ``PriceSwaptionResponse`` flatbuffer and rejects every malformed
  shape (empty, malformed root, count mismatch).
* ``price_swaption_batch`` calls ``EngineClient.call`` exactly once per
  batch with the right RPC + bytes (assembled from the resolved bundle)
  and decodes whatever the engine returns.
* ``EngineClient.call`` exceptions bubble unchanged (the route
  handler's :func:`map_engine_client_error` is responsible for
  translating them to the error envelope).
  keying field — independent of the FB encode but required for future
  grouping policies.
"""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import date

import flatbuffers
import pytest

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.enums.IrModelType import (
    IrModelType,
)
from quantra_common.engine_client._generated.quantra.enums.PayReceive import PayReceive
from quantra_common.engine_client._generated.quantra.FixedCoupons import FixedCoupons
from quantra_common.engine_client._generated.quantra.IborCoupons import IborCoupons
from quantra_common.engine_client._generated.quantra.ModelPayload import ModelPayload
from quantra_common.engine_client._generated.quantra.PriceSwaptionRequest import (
    PriceSwaptionRequest,
)
from quantra_common.engine_client._generated.quantra.PriceSwaptionResponse import (
    PriceSwaptionResponseT,
)
from quantra_common.engine_client._generated.quantra.SwapCoupons import SwapCoupons
from quantra_common.engine_client._generated.quantra.SwapLeg import SwapLeg
from quantra_common.engine_client._generated.quantra.SwaptionModelSpec import (
    SwaptionModelSpec,
)
from quantra_common.engine_client._generated.quantra.SwaptionResponse import (
    SwaptionResponseT,
)
from quantra_common.engine_client._generated.quantra.SwaptionVolConstantSpec import (
    SwaptionVolConstantSpec,
)
from quantra_common.engine_client._generated.quantra.SwaptionVolPayload import (
    SwaptionVolPayload,
)
from quantra_common.engine_client._generated.quantra.SwaptionVolSpec import (
    SwaptionVolSpec,
)
from quantra_common.engine_client._generated.quantra.VanillaSwap import (
    VanillaSwap as VanillaSwapTbl,
)
from quantra_common.engine_client._generated.quantra.VolPayload import VolPayload
from quantra_orchestrator.pricing._trade_fields import InvalidTradeFieldError
from quantra_orchestrator.pricing._translator import (
    CurveRole,
    ResolvedMarketData,
    resolved_curve_id,
)
from quantra_orchestrator.pricing.concurrency import EngineBatch
from quantra_orchestrator.pricing.swap_ir.models import ResolvedIndex
from quantra_orchestrator.pricing.swaption.engine_io import (
    SWAPTION_ENGINE_RPC,
    build_swaption_request,
    decode_swaption_response,
    price_swaption_batch,
)
from quantra_orchestrator.pricing.swaption.errors import (
    SwaptionCurveResolutionFailedError,
    SwaptionMissingTradeFieldsError,
    SwaptionQuoteResolutionFailedError,
    SwaptionSurfaceResolutionFailedError,
)
from quantra_orchestrator.pricing.swaption.models import (
    ResolvedCurve,
    ResolvedQuoteValue,
    ResolvedSwaptionModel,
    ResolvedVolSurface,
    SwaptionResult,
    SwaptionTrade,
)

_VOL_QUOTE_ID = "USD.SWPTN.ATM.5Y10Y.VOL"


# ---------------------------------------------------------------------------
# Builders
# ---------------------------------------------------------------------------


def _deposit_point(
    *, quote_id: str | None = "USD.IRS.1Y", rate: float | None = None
) -> dict[str, object]:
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


def _vol_surface(
    surface_id: uuid.UUID | None = None,
    *,
    name: str = "USD-ATM",
    kind: str = "SwaptionVolSpec",
    base: dict[str, object] | None = None,
    payload: dict[str, object] | None = None,
) -> ResolvedVolSurface:
    if payload is None:
        payload = {
            "swap_index_id": "EUR_SWAP_6M",
            "base": base if base is not None else {"quote_id": _VOL_QUOTE_ID},
        }
    return ResolvedVolSurface(id=surface_id, name=name, kind=kind, payload=payload)


def _model(
    model_id: uuid.UUID | None = None,
    *,
    name: str = "HW-LATTICE",
    kind: str = "HullWhiteLattice",
    payload: dict[str, object] | None = None,
) -> ResolvedSwaptionModel:
    return ResolvedSwaptionModel(
        id=model_id,
        name=name,
        kind=kind,
        payload=payload if payload is not None else {"hw_a": 0.05, "hw_sigma": 0.01},
    )


def _resolved(
    *,
    curves: list[ResolvedCurve] | None = None,
    quotes: list[ResolvedQuoteValue] | None = None,
    vol_surfaces: list[ResolvedVolSurface] | None = None,
    models: list[ResolvedSwaptionModel] | None = None,
    as_of: str = "2026-05-13",
) -> ResolvedMarketData:
    """Default: one curve + one vol surface + one model, all quote-substituted."""

    if curves is None:
        curves = [_resolved_curve(uuid.uuid4())]
    if quotes is None:
        quotes = [_quote(), _quote(_VOL_QUOTE_ID, 0.65)]
    if vol_surfaces is None:
        vol_surfaces = [_vol_surface()]
    if models is None:
        models = [_model()]
    return ResolvedMarketData(
        as_of=as_of,
        curves=tuple(curves),
        quotes=tuple(quotes),
        vol_surfaces=tuple(vol_surfaces),
        models=tuple(models),
        index=_euribor_6m(),
    )


def _euribor_6m() -> ResolvedIndex:
    """Euribor 6M stated in full (the underlying float index is required)."""

    return ResolvedIndex(
        id=None,
        name="EURIBOR_6M",
        kind="Ibor",
        currency="EUR",
        calendar="TARGET",
        day_counter="Actual360",
        body={"tenor": {"n": 6, "unit": "Months"}, "fixing_days": 2},
    )


def _trade(name: str = "t-1", **swaption_kwargs: object) -> SwaptionTrade:
    # Explicit economics — the wire layer no longer supplies silent
    # defaults (422 ``swaption_missing_trade_fields`` otherwise). Values
    # match the historical fixture defaults so golden bytes are unchanged.
    body: dict[str, object] = {
        "exercise_type": "European",
        "notional": 1_000_000.0,
        "strike": 0.035,
        "exercise_date": "2026-01-15",
        "effective_date": "2026-01-17",
        "termination_date": "2031-01-17",
        "swap_type": "Payer",
    }
    body.update(swaption_kwargs)
    return SwaptionTrade(swaption_id=None, name=name, swaption=body)


def _decode_constant_surface(
    request: PriceSwaptionRequest,
) -> tuple[bytes | None, int, float, bytes | None]:
    """Return ``(surface_id, swaption_payload_type, constant_vol, base_quote_id)``."""

    volatility = request.Pricing().Volatility()
    assert volatility is not None
    surface = volatility.VolSurfaces(0)
    assert surface is not None
    assert surface.PayloadType() == VolPayload.SwaptionVolSpec
    sv_table = surface.Payload()
    sv = SwaptionVolSpec()
    sv.Init(sv_table.Bytes, sv_table.Pos)
    const_table = sv.Payload()
    const = SwaptionVolConstantSpec()
    const.Init(const_table.Bytes, const_table.Pos)
    base = const.Base()
    assert base is not None
    return surface.Id(), sv.PayloadType(), base.ConstantVol(), base.QuoteId()


def _make_response_bytes(npvs: list[float]) -> bytes:
    """Synthesise a ``PriceSwaptionResponse`` flatbuffer with given NPVs."""

    response = PriceSwaptionResponseT()
    response.swaptions = []
    for npv in npvs:
        s = SwaptionResponseT()
        s.npv = npv
        s.impliedVolatility = 0.20
        s.atmForward = 0.03
        s.annuity = 4.4e6
        s.delta = 0.5
        s.vega = npv * 0.01
        s.gamma = 0.0
        s.theta = 0.0
        s.dv01 = 0.0
        response.swaptions.append(s)
    builder = flatbuffers.Builder(256)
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


def test_swaption_engine_rpc_is_price_swaption() -> None:
    """The 07-plan's ``PRICE_SWAPTION`` placeholder matches the canonical enum.

    Pinned: a future enum rename (or a typo in a downstream
    refactor) won't silently retarget the orchestrator.
    """

    assert SWAPTION_ENGINE_RPC is EngineRpc.PRICE_SWAPTION
    assert str(SWAPTION_ENGINE_RPC) == "PriceSwaption"


def test_build_request_emits_a_parseable_flatbuffer() -> None:
    """Output is a valid ``PriceSwaptionRequest`` flatbuffer with one swaption per trade.

    The ``as_of`` now comes from the resolved bundle, not ``shared_inputs``.
    """

    trades = [_trade("a"), _trade("b")]

    raw = build_swaption_request(trades, resolved=_resolved())

    request = PriceSwaptionRequest.GetRootAs(raw, 0)
    assert request.SwaptionsLength() == 2
    pricing = request.Pricing()
    assert pricing is not None
    assert pricing.AsOfDate() == b"2026-05-13"


def test_build_request_carries_resolved_surface_and_model() -> None:
    """The surface + model are the *resolved* ones: real ids, supplied vol.

    The faithful translator replaces the canonical
    ``swaption_vol`` / flat-0.20 / ``black_model`` fixture: the encoded surface
    carries the resolved ``app.vol_surfaces`` UUID and the supplied vol level
    (0.65), and the model carries the resolved ``app.swaption_models`` UUID.
    """

    surface_id = uuid.uuid4()
    model_id = uuid.uuid4()
    resolved = _resolved(
        vol_surfaces=[_vol_surface(surface_id)],
        models=[_model(model_id)],
    )

    raw = build_swaption_request([_trade()], resolved=resolved)

    request = PriceSwaptionRequest.GetRootAs(raw, 0)
    volatility = request.Pricing().Volatility()
    assert volatility is not None
    assert volatility.VolSurfacesLength() == 1
    assert volatility.ModelsLength() == 1

    sid, payload_type, constant_vol, base_quote_id = _decode_constant_surface(request)
    # Resolved entity id, not the canonical "swaption_vol" string.
    assert sid == str(surface_id).encode()
    assert sid != b"swaption_vol"
    assert payload_type == SwaptionVolPayload.SwaptionVolConstantSpec
    # Supplied vol level reached the bytes (not the canonical 0.20), quote dropped.
    assert constant_vol == pytest.approx(0.65)
    assert not base_quote_id  # None / b"": server-side quote resolution

    model = volatility.Models(0)
    assert model is not None
    assert model.Id() == str(model_id).encode()
    assert model.Id() != b"black_model"
    assert model.PayloadType() == ModelPayload.SwaptionModelSpec
    model_table = model.Payload()
    swaption_model = SwaptionModelSpec()
    swaption_model.Init(model_table.Bytes, model_table.Pos)
    assert swaption_model.ModelType() == IrModelType.HullWhiteLattice


def test_build_request_substitutes_inline_constant_vol() -> None:
    """An inline ``constant_vol`` (no quote_id) is carried through verbatim."""

    resolved = _resolved(
        quotes=[_quote()],
        vol_surfaces=[_vol_surface(base={"constant_vol": 0.18})],
    )
    raw = build_swaption_request([_trade()], resolved=resolved)
    request = PriceSwaptionRequest.GetRootAs(raw, 0)
    _sid, _pt, constant_vol, _qid = _decode_constant_surface(request)
    assert constant_vol == pytest.approx(0.18)


def test_build_request_per_trade_refs_carry_resolved_ids() -> None:
    """Per-trade discount/forwarding/volatility/model refs equal the resolved ids."""

    discount_id = uuid.uuid4()
    forwarding_id = uuid.uuid4()
    surface_id = uuid.uuid4()
    model_id = uuid.uuid4()
    resolved = _resolved(
        curves=[
            _resolved_curve(discount_id),
            _resolved_curve(forwarding_id, name="USD-FWD"),
        ],
        vol_surfaces=[_vol_surface(surface_id)],
        models=[_model(model_id)],
    )

    raw = build_swaption_request([_trade()], resolved=resolved)
    request = PriceSwaptionRequest.GetRootAs(raw, 0)
    swaption = request.Swaptions(0)
    assert swaption is not None
    assert swaption.Volatility() == str(surface_id).encode()
    assert swaption.Model() == str(model_id).encode()
    # Engine >= 0.10.0: the swaption's curves live on the underlying's legs —
    # the ONE discounting curve on both legs, the forwarding curve on the
    # floating leg only.
    underlying = swaption.Swaption().Underlying()
    vs = VanillaSwapTbl()
    vs.Init(underlying.Bytes, underlying.Pos)
    fixed_leg = vs.FixedLeg()
    floating_leg = vs.FloatingLeg()
    assert fixed_leg.DiscountingCurve() == str(discount_id).encode()
    assert floating_leg.DiscountingCurve() == str(discount_id).encode()
    assert floating_leg.ForwardingCurve() == str(forwarding_id).encode()
    assert fixed_leg.ForwardingCurve() is None
    # None of the canonical placeholders leak into the wire references.
    for ref in (
        fixed_leg.DiscountingCurve(),
        floating_leg.ForwardingCurve(),
        swaption.Volatility(),
        swaption.Model(),
    ):
        assert ref not in (b"discount", b"swaption_vol", b"black_model")
    # The underlying float leg references the interim default forwarding index,
    # never a canonical curve / index id.
    assert _ibor_coupons(floating_leg).Index().Id() == b"EURIBOR_6M"


def test_build_request_missing_quote_raises_swaption_quote_resolution_failed() -> None:
    """A surface quote_id with no resolved value → ``swaption_quote_resolution_failed``."""

    resolved = _resolved(
        quotes=[_quote()],  # curve quote only; the surface quote is unresolved
        vol_surfaces=[_vol_surface(base={"quote_id": _VOL_QUOTE_ID})],
    )
    with pytest.raises(SwaptionQuoteResolutionFailedError) as excinfo:
        build_swaption_request([_trade()], resolved=resolved)
    assert excinfo.value.status_code == 422
    assert excinfo.value.code == "swaption_quote_resolution_failed"


def test_build_request_unknown_surface_kind_raises_surface_resolution_failed() -> None:
    """An unmapped surface kind → ``swaption_surface_resolution_failed`` (422).

    ``OptionletVolSpec`` (cap/floor) is not one the translator maps; ``BlackVolSpec``
    is now the mapped equity kind, so it is no longer the "unknown" example.
    """

    resolved = _resolved(vol_surfaces=[_vol_surface(kind="OptionletVolSpec")])
    with pytest.raises(SwaptionSurfaceResolutionFailedError) as excinfo:
        build_swaption_request([_trade()], resolved=resolved)
    assert excinfo.value.status_code == 422
    assert excinfo.value.code == "swaption_surface_resolution_failed"


def test_build_request_unknown_helper_kind_raises_curve_resolution_failed() -> None:
    """An unmapped curve ``point_type`` → ``swaption_curve_resolution_failed`` (422)."""

    bad_point: dict[str, object] = {
        "point_type": "WidgetHelper",
        "point": {"quote_id": "USD.IRS.1Y"},
    }
    resolved = _resolved(curves=[_resolved_curve(uuid.uuid4(), points=[bad_point])])
    with pytest.raises(SwaptionCurveResolutionFailedError) as excinfo:
        build_swaption_request([_trade()], resolved=resolved)
    assert excinfo.value.status_code == 422
    assert excinfo.value.code == "swaption_curve_resolution_failed"


def test_build_request_rejects_missing_required_fields() -> None:
    """A missing strike/notional/date is a typed 422, never a fixture-default swaption."""

    trade = SwaptionTrade(swaption_id=None, name="s-1", swaption={"exercise_type": "European"})
    with pytest.raises(SwaptionMissingTradeFieldsError) as exc_info:
        build_swaption_request([trade], resolved=_resolved())
    exc = exc_info.value
    assert exc.status_code == 422
    assert exc.code == "swaption_missing_trade_fields"
    missing = {d["field"] for d in exc.details or []}
    assert missing == {
        "notional",
        "strike",
        "exercise_date",
        "effective_date",
        "termination_date",
    }


def test_build_request_honors_per_trade_overrides() -> None:
    """``trade.swaption`` keys override per-leg defaults; faithful pricing stays."""

    trade = _trade(
        "custom",
        notional=2_500_000.0,
        strike=0.04,
        swap_type="Receiver",
        exercise_date="2030-06-15",
        effective_date="2030-06-17",
        termination_date="2035-06-17",
    )
    raw = build_swaption_request([trade], resolved=_resolved())
    request = PriceSwaptionRequest.GetRootAs(raw, 0)
    swaption = request.Swaptions(0)
    assert swaption is not None
    swap = swaption.Swaption()
    assert swap is not None
    assert swap.ExerciseDate() == b"2030-06-15"
    underlying = swap.Underlying()
    assert underlying is not None
    vs = VanillaSwapTbl()
    vs.Init(underlying.Bytes, underlying.Pos)
    # ``Receiver`` = the party receives the fixed leg and pays the floating leg.
    fl = vs.FixedLeg()
    assert fl is not None
    assert fl.PayReceive() == PayReceive.Receive
    assert vs.FloatingLeg().PayReceive() == PayReceive.Pay
    assert fl.Notional() == pytest.approx(2_500_000.0)
    assert _fixed_coupons(fl).Rate() == pytest.approx(0.04)


def _index_with_tenor(n: int, unit: str) -> ResolvedIndex:
    """A resolved underlying-swap float index at the given tenor (pure config)."""

    return ResolvedIndex(
        id=uuid.uuid4(),
        name="TEST-IBOR",
        kind="IborIndex",
        currency="USD",
        calendar="TARGET",
        day_counter="Actual360",
        body={"tenor": {"n": n, "unit": unit}, "fixing_days": 2},
    )


def _underlying_float_frequency(resolved: ResolvedMarketData) -> int:
    """Encode a swaption with ``resolved`` and read back the float-leg frequency."""

    trade = _trade(fixed_leg={"day_counter": "Thirty360", "schedule": {"frequency": "Annual"}})
    raw = build_swaption_request([trade], resolved=resolved)
    request = PriceSwaptionRequest.GetRootAs(raw, 0)
    underlying = request.Swaptions(0).Swaption().Underlying()
    vs = VanillaSwapTbl()
    vs.Init(underlying.Bytes, underlying.Pos)
    return int(vs.FloatingLeg().Schedule().Frequency())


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
def test_underlying_float_frequency_follows_index_tenor(n: int, unit: str, expected: int) -> None:
    """the underlying-swap float schedule frequency follows the index tenor.

    A 3M index must pay quarterly float coupons, a 6M index semi-annually, etc.
    — the same tenor→frequency derivation originally applied to swap_ir, now shared so
    the underlying float schedule and the projection index can never disagree.
    Previously the frequency was hardcoded ``Semiannual``.
    """

    resolved = _resolved()
    resolved = ResolvedMarketData(
        as_of=resolved.as_of,
        curves=resolved.curves,
        quotes=resolved.quotes,
        vol_surfaces=resolved.vol_surfaces,
        models=resolved.models,
        index=_index_with_tenor(n, unit),
    )
    assert _underlying_float_frequency(resolved) == expected


def test_swaption_without_index_is_rejected() -> None:
    """No resolved index → 422; there is no placeholder Euribor-6M index."""

    base = _resolved()
    resolved = ResolvedMarketData(
        as_of=base.as_of,
        curves=base.curves,
        quotes=base.quotes,
        vol_surfaces=base.vol_surfaces,
        models=base.models,
    )
    with pytest.raises(SwaptionCurveResolutionFailedError):
        build_swaption_request([_trade()], resolved=resolved)


def test_underlying_float_frequency_required_for_uncleanly_divisible_tenor() -> None:
    """A tenor with no exact frequency (5M) needs the floating frequency stated."""

    base = _resolved()
    resolved = ResolvedMarketData(
        as_of=base.as_of,
        curves=base.curves,
        quotes=base.quotes,
        vol_surfaces=base.vol_surfaces,
        models=base.models,
        index=_index_with_tenor(5, "Months"),
    )
    with pytest.raises(InvalidTradeFieldError):
        _underlying_float_frequency(resolved)


def test_decode_response_round_trips_a_one_trade_payload() -> None:
    body = _make_response_bytes([12345.5])
    decoded = decode_swaption_response(body, expected_count=1)
    assert len(decoded) == 1
    assert isinstance(decoded[0], SwaptionResult)
    assert decoded[0].npv == pytest.approx(12345.5)
    assert decoded[0].vega == pytest.approx(123.455)
    assert "implied_volatility" in decoded[0].extras


def test_decode_response_round_trips_multi_trade_payload_in_order() -> None:
    body = _make_response_bytes([1.0, 2.0, 3.0])
    decoded = decode_swaption_response(body, expected_count=3)
    assert [r.npv for r in decoded] == [
        pytest.approx(1.0),
        pytest.approx(2.0),
        pytest.approx(3.0),
    ]


def test_decode_response_absent_greeks_decode_to_none() -> None:
    """Greeks are ``= null`` optionals (engine >= 0.8.0): absent decodes to ``None``."""

    response = PriceSwaptionResponseT()
    swaption = SwaptionResponseT()
    swaption.npv = 1234.5
    # Every greek / diagnostic left ``None`` => absent on the wire.
    response.swaptions = [swaption]
    builder = flatbuffers.Builder(256)
    builder.Finish(response.Pack(builder))
    decoded = decode_swaption_response(bytes(builder.Output()), expected_count=1)
    assert decoded[0].npv == pytest.approx(1234.5)
    assert decoded[0].vega is None
    assert decoded[0].delta is None
    assert all(decoded[0].extras[k] is None for k in ("gamma", "theta", "dv01", "annuity"))


def test_decode_response_rejects_empty_body() -> None:
    with pytest.raises(ValueError, match="empty engine response"):
        decode_swaption_response(b"", expected_count=1)


def test_decode_response_rejects_malformed_root() -> None:
    """A buffer that is not a ``PriceSwaptionResponse`` flatbuffer is rejected."""

    with pytest.raises(ValueError, match=r"malformed engine response|expected "):
        decode_swaption_response(b"this-is-not-a-flatbuffer", expected_count=1)


def test_decode_response_rejects_count_mismatch() -> None:
    body = _make_response_bytes([1.0, 2.0])
    with pytest.raises(ValueError, match="returned 2 result\\(s\\), expected 3"):
        decode_swaption_response(body, expected_count=3)


async def test_price_swaption_batch_round_trip() -> None:
    body = _make_response_bytes([42.0])
    engine = _FakeEngine(response=body)
    surface_id = uuid.uuid4()
    batch: EngineBatch[SwaptionTrade] = EngineBatch(
        trades=(_trade("a"),),
        shared_inputs={"as_of": "2026-05-13", "vol_surface_kind": "SwaptionVolSpec"},
    )

    results: Sequence[SwaptionResult] = await price_swaption_batch(
        engine, batch, resolved=_resolved(vol_surfaces=[_vol_surface(surface_id)])
    )

    assert len(engine.calls) == 1
    rpc, request_bytes = engine.calls[0]
    assert rpc is EngineRpc.PRICE_SWAPTION
    # The bytes EngineClient.call received decode into a faithful request:
    # the supplied vol is present (not the canonical 0.20) and the surface id is
    # the resolved one.
    parsed = PriceSwaptionRequest.GetRootAs(request_bytes, 0)
    assert parsed.SwaptionsLength() == 1
    sid, _pt, constant_vol, base_quote_id = _decode_constant_surface(parsed)
    assert sid == str(surface_id).encode()
    assert constant_vol == pytest.approx(0.65)
    assert not base_quote_id
    assert len(results) == 1
    assert results[0].npv == pytest.approx(42.0)


async def test_price_swaption_batch_propagates_engine_exceptions() -> None:
    engine = _FakeEngine()
    engine.set_exception(NotImplementedError("stub backend"))
    batch: EngineBatch[SwaptionTrade] = EngineBatch(trades=(_trade(),), shared_inputs={})

    with pytest.raises(NotImplementedError, match="stub backend"):
        await price_swaption_batch(engine, batch, resolved=_resolved())


# ---------------------------------------------------------------------------
# Bytes-unchanged regression (role-split is a pure refactor for the
# EUR-6M fixture). Golden bytes captured from the previous swaption request path.
# ---------------------------------------------------------------------------

# golden = the canonical engine-0.11.0 wire (the compose engine pin), captured
# from the v0.11.0-tag bindings: the underlying is two 0.10.0 ``SwapLeg``s
# (curves on the legs; ``PriceSwaption`` keeps only swaption / volatility /
# model). NPV parity vs the engine-0.6.0 baseline was checked against a
# running engine at the pin bump.
# Re-captured for engine 0.17.5: every request root now carries `price_only` (written
# false by ForceDefaults); decoded, the request is otherwise identical to the 0.17.3 bytes.
_SWAPTION_GOLDEN_HEX = (
    "14000000000000000c0010000c000800070006000c0000000000000008000000d40200000100000010000000"
    "00000a0010000c00080004000a0000000c000000340000006c0000002400000034343434343434342d343434"
    "342d343434342d343434342d343434343434343434343434000000002400000033333333333333332d333333"
    "332d333333332d333333332d3333333333333333333333330000120014001300120011000c0000000b000400"
    "120000001800000000000001100200000000000008000e000800040008000000280000004001000000001e00"
    "2c002b002400180000001400130012000000000011000c00080004001e000000280000005000000084000000"
    "00020200ac0000000000000080842e4100000000d4000000000000012400000032323232323232322d323232"
    "322d323232322d323232322d323232323232323232323232000000002400000031313131313131312d313131"
    "312d313131312d313131312d313131313131313131313131000000000c00180014000800000007000c000000"
    "0000000000000000000000000000000004000000befdffff040000000a00000045555249424f525f364d0000"
    "40ffffff000000000202020b0c00000018000000000000200a000000323033312d30312d313700000a000000"
    "323032362d30312d3137000003000000455552001c002800270020001400000010000f000e00000000000d00"
    "080004001c00000024000000500000000001020e680000000000000080842e41000000009000000000000000"
    "2400000031313131313131312d313131312d313131312d313131312d31313131313131313131313100000600"
    "0c00040006000000ec51b81e85eba13f14001800170010000c000b000a000900080007001400000000000000"
    "020202000c00000018000000000000200a000000323033312d30312d313700000a000000323032362d30312d"
    "3137000003000000455552000a000000323032362d30312d313500000000160018001400100000000c000000"
    "080000000000040016000000200000002c0000007801000054030000600300000c0008000700060005000400"
    "0c0000000001000008000c000800040008000000080000007c000000010000000400000076ffffff1c000000"
    "000000023800000000000e002400230014000c00080007000e00000000000000320000007b14ae47e17a843f"
    "9a9999999999a93f00000000000000032400000034343434343434342d343434342d343434342d343434342d"
    "343434343434343434343434000000000100000004000000eeffffff18000000000000028400000000000a00"
    "12000c000b0004000a0000001400000000000001580000000000060008000400060000001800000014002000"
    "1c001b001a001900180017000c000400140000009a9999999999c93f00000000000000000000000100010220"
    "040000000a000000323032362d30352d313300000b0000004555525f535741505f364d002400000033333333"
    "333333332d333333332d333333332d333333332d33333333333333333333333300000a000c00080000000400"
    "0a000000080000005c01000002000000b00000000400000068ffffff100000001c000000000004005c000000"
    "0a000000323032362d30352d31330000010000000400000058ffffff18000000000000011000180010000c00"
    "08000700060005001000000000010220020000000c0000006abc74931804a63fccfeffff0000000801000000"
    "2400000032323232323232322d323232322d323232322d323232322d32323232323232323232323200000000"
    "1000140010000f000e000d000800040010000000100000001c00000000000400680000000a00000032303236"
    "2d30352d31330000010000000c00000008000c000b00040008000000180000000000000110001c0010000c00"
    "080007000600050010000000000102200200000010000000c3f5285c8fc2a53f0000000080ffffff00000008"
    "010000002400000031313131313131312d313131312d313131312d313131312d313131313131313131313131"
    "00000000010000001c000000180020001c001800170010000c000b000a00090008000400180000001c000000"
    "000002200200000020000000000000002400000030000000030000004555520008000c000800070008000000"
    "00000005060000000a00000045555249424f525f364d00000a00000045555249424f525f364d00000a000000"
    "323032362d30352d313300000a000000323032362d30352d31330000"
)


def test_build_request_bytes_are_stable() -> None:
    """A EUR swaption on Euribor 6M produces stable engine bytes (encoder regression guard).

    Re-captured when the placeholder index was removed: the index is stated and
    registered under its own id (``EURIBOR_6M``).
    """

    discount_id = uuid.UUID("11111111-1111-1111-1111-111111111111")
    forwarding_id = uuid.UUID("22222222-2222-2222-2222-222222222222")
    vol_id = uuid.UUID("33333333-3333-3333-3333-333333333333")
    model_id = uuid.UUID("44444444-4444-4444-4444-444444444444")
    discount = _resolved_curve(
        discount_id, name="USD-DISC", points=[_deposit_point(quote_id=None, rate=0.0425)]
    )
    forwarding = _resolved_curve(
        forwarding_id, name="USD-FWD", points=[_deposit_point(quote_id=None, rate=0.0430)]
    )
    vol = _vol_surface(vol_id, base={"constant_vol": 0.2})
    model = _model(model_id)
    resolved = ResolvedMarketData(
        as_of="2026-05-13",
        curves=(discount, forwarding),
        quotes=(),
        curve_roles={
            CurveRole.DISCOUNT: resolved_curve_id(discount),
            CurveRole.FORWARDING: resolved_curve_id(forwarding),
        },
        vol_surfaces=(vol,),
        models=(model,),
        index=_euribor_6m(),
    )
    # Euribor 6M: the fixed leg takes the EUR standard (annual 30/360 TARGET).
    trade = SwaptionTrade(
        swaption_id=None,
        name="s-1",
        swaption={
            "notional": 1_000_000.0,
            "strike": 0.035,
            "exercise_date": "2026-01-15",
            "effective_date": "2026-01-17",
            "termination_date": "2031-01-17",
            "swap_type": "Payer",
        },
    )
    raw = build_swaption_request([trade], resolved=resolved)
    assert raw.hex() == _SWAPTION_GOLDEN_HEX

    # Decode the golden bytes back and assert the intended underlying legs.
    request = PriceSwaptionRequest.GetRootAs(raw, 0)
    swaption = request.Swaptions(0)
    assert swaption is not None
    assert swaption.Volatility() == str(vol_id).encode()
    assert swaption.Model() == str(model_id).encode()
    underlying = swaption.Swaption().Underlying()
    vs = VanillaSwapTbl()
    vs.Init(underlying.Bytes, underlying.Pos)
    fixed_leg = vs.FixedLeg()
    floating_leg = vs.FloatingLeg()
    assert fixed_leg.PayReceive() == PayReceive.Pay
    assert floating_leg.PayReceive() == PayReceive.Receive
    assert fixed_leg.Currency() == b"EUR"
    assert floating_leg.Currency() == b"EUR"
    assert _fixed_coupons(fixed_leg).Rate() == pytest.approx(0.035)
    assert _ibor_coupons(floating_leg).Index().Id() == b"EURIBOR_6M"
    # One discount curve on both legs (the engine prices a swaption on one),
    # the forwarding curve on the floating leg only.
    assert fixed_leg.DiscountingCurve() == str(discount_id).encode()
    assert floating_leg.DiscountingCurve() == str(discount_id).encode()
    assert floating_leg.ForwardingCurve() == str(forwarding_id).encode()
    assert fixed_leg.ForwardingCurve() is None
