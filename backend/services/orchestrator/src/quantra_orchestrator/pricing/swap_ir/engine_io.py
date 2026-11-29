"""Engine wire-layer for the IR-swap pricing path.

Three callables:

* :func:`build_swap_ir_request` — turn one :class:`EngineBatch[IrSwapTrade]`
  into the FlatBuffers-encoded payload the engine expects on the
  ``PriceVanillaSwap`` RPC.
* :func:`decode_swap_ir_response` — turn the engine's response bytes
  (a ``PriceVanillaSwapResponse`` flatbuffer root) into a
  ``Sequence[IrSwapResult]`` (one per trade in the batch, in input
  order).
* :func:`price_swap_ir_batch` — the per-product translator the
  concurrency seam's :func:`execute` runner injects via its
  ``price_batch=`` parameter. Composes the two callables above
  around a single :class:`EngineClient.call`.

The ``Pricing`` context is a faithful encoding of the caller's resolved
curves, index and quotes built by
:mod:`quantra_orchestrator.pricing._translator`. The trade body is read
strictly by :func:`build_underlying_swap` (shared with the swaption
underlying): required economics (``notional``, ``fixed_rate``,
``swap_type``, ``effective_date``, ``termination_date``,
``fixed_leg.day_counter``, ``fixed_leg.schedule.frequency``); conventions
from the float index unless stated (schedule calendars, floating
frequency, floating day counter); unknown keys, unknown enum names and wrong
JSON types are the 422 ``invalid_trade_field``. The saved body's
``pricing`` block carries market references, not trade inputs.

The RPC name is :attr:`EngineRpc.PRICE_VANILLA_SWAP` — the canonical
entry in the engine's ``rpc_service QuantraServer`` block — for an IBOR float
index. When the float index is registered as an OVERNIGHT index (``IndexDef.
index_type == Overnight``: SONIA, SOFR, ESTR, ...) the same ``/v1`` swap is
sent as an ``OisSwap`` on :attr:`EngineRpc.PRICE_OIS_SWAP`: engine >= 0.10.0
accepts an overnight index only through ``OvernightCoupons``, which
``VanillaSwap.floating_leg`` does not take (``docs/http-api.md`` § "Swap
legs"). See :func:`swap_ir_engine_rpc`.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date
from typing import Any, Final

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import (
    BusinessDayConvention,
)
from quantra_common.engine_client._generated.quantra.enums.DateGenerationRule import (
    DateGenerationRule,
)
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.enums.PayReceive import PayReceive
from quantra_common.engine_client._generated.quantra.enums.RateAveragingType import (
    RateAveragingType,
)
from quantra_common.engine_client._generated.quantra.enums.SwapFlowKind import SwapFlowKind
from quantra_common.engine_client._generated.quantra.FixedCoupons import FixedCouponsT
from quantra_common.engine_client._generated.quantra.IborCoupons import IborCouponsT
from quantra_common.engine_client._generated.quantra.IndexDef import IndexDefT
from quantra_common.engine_client._generated.quantra.OisSwap import OisSwapT
from quantra_common.engine_client._generated.quantra.OvernightCoupons import OvernightCouponsT
from quantra_common.engine_client._generated.quantra.PriceOisSwap import PriceOisSwapT
from quantra_common.engine_client._generated.quantra.PriceOisSwapRequest import (
    PriceOisSwapRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceOisSwapResponse import (
    PriceOisSwapResponse,
)
from quantra_common.engine_client._generated.quantra.PriceVanillaSwap import (
    PriceVanillaSwapT,
)
from quantra_common.engine_client._generated.quantra.PriceVanillaSwapRequest import (
    PriceVanillaSwapRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceVanillaSwapResponse import (
    PriceVanillaSwapResponse,
)
from quantra_common.engine_client._generated.quantra.Schedule import ScheduleT
from quantra_common.engine_client._generated.quantra.SwapCoupons import SwapCoupons
from quantra_common.engine_client._generated.quantra.SwapLeg import SwapLegT
from quantra_common.engine_client._generated.quantra.SwapLegFlow import SwapLegFlow
from quantra_common.engine_client._generated.quantra.VanillaSwap import VanillaSwapT
from quantra_orchestrator.engine.errors import EngineMissingFixingError
from quantra_orchestrator.pricing._fb_helpers import build_index_ref
from quantra_orchestrator.pricing._trade_fields import (
    InvalidTradeFieldError,
    ScheduleDefaults,
    check_dates_ordered,
    read_bool,
    read_date,
    read_enum,
    read_int,
    read_number,
    read_object,
    read_rate,
    read_schedule,
    reject_unknown_keys,
    require_enum,
)
from quantra_orchestrator.pricing._translator import (
    CurveRole,
    QuoteResolutionError,
    ResolvedMarketData,
    TranslationError,
    build_pricing_from_resolved,
    float_leg_frequency,
    forwarding_index_is_overnight,
    resolved_curve_id,
    translate_index,
)
from quantra_orchestrator.pricing.concurrency import DEFAULT_MAX_CONCURRENCY, EngineBatch
from quantra_orchestrator.pricing.errors import map_generic_translation_error
from quantra_orchestrator.pricing.fixings import provenance_of
from quantra_orchestrator.pricing.market_bundle import BundleItem, pack_request, price_bundle
from quantra_orchestrator.pricing.swap_ir.errors import (
    SwapIrCurveResolutionFailedError,
    SwapIrMissingTradeFieldsError,
    SwapIrQuoteResolutionFailedError,
)
from quantra_orchestrator.pricing.swap_ir.models import (
    IrSwapResult,
    IrSwapTrade,
    SwapFlow,
)
from quantra_orchestrator.tracing.stages import serialize_fb_object

SWAP_IR_ENGINE_RPC: Final[EngineRpc] = EngineRpc.PRICE_VANILLA_SWAP
# The RPC an overnight-index swap goes to (``OisSwap`` / ``OvernightCoupons``).
SWAP_IR_OIS_ENGINE_RPC: Final[EngineRpc] = EngineRpc.PRICE_OIS_SWAP


def swap_ir_engine_rpc(resolved: ResolvedMarketData) -> EngineRpc:
    """The engine RPC a swap on ``resolved``'s float index is priced through.

    ``PriceOisSwap`` when the float index is registered as an overnight index
    (:func:`forwarding_index_is_overnight`, the registered ``IndexDef``'s
    ``index_type``), else ``PriceVanillaSwap``.
    """

    with mapped_translation_errors(resolved):
        overnight = forwarding_index_is_overnight(resolved)
    return SWAP_IR_OIS_ENGINE_RPC if overnight else SWAP_IR_ENGINE_RPC


@contextmanager
def mapped_translation_errors(resolved: ResolvedMarketData) -> Iterator[None]:
    """Map translation failures to the swap_ir 422s (one place for the whole build)."""

    try:
        yield
    except QuoteResolutionError as exc:
        raise SwapIrQuoteResolutionFailedError(
            missing_canonical_ids=exc.missing_canonical_ids,
            as_of=resolved.as_of,
        ) from exc
    except TranslationError as exc:
        generic = map_generic_translation_error(exc, product=_PRODUCT)
        if generic is not None:
            raise generic from exc
        raise SwapIrCurveResolutionFailedError(
            reason=str(getattr(exc, "reason", exc)),
            details=getattr(exc, "details", None),
        ) from exc


# A vanilla swap is exactly two ``SwapLeg``s: ``fixed_leg`` (``legs[0]``) and
# ``floating_leg`` (``legs[1]``) — the engine's ``VanillaSwap`` table order.
_VANILLA_SWAP_LEG_COUNT: Final[int] = 2

# Economic fields with NO sensible market-convention default. Historically a
# missing key here silently priced a fixture swap (3.5 % fixed rate, 1M
# notional, a 2025→2030 schedule). Now a hard 422
# ``swap_ir_missing_trade_fields`` per field.
_REQUIRED_SWAP_FIELDS: Final[tuple[str, ...]] = (
    "notional",
    "fixed_rate",
    "effective_date",
    "termination_date",
)


def _require_trade_fields(
    body: Mapping[str, Any],
    required: tuple[str, ...],
    *,
    product: str,
) -> None:
    """Raise the typed 422 when a required economic field is absent/empty."""

    missing = [field for field in required if body.get(field) in (None, "")]
    if missing:
        raise SwapIrMissingTradeFieldsError(product=product, missing_fields=missing)


def build_swap_ir_request(
    trades: Sequence[IrSwapTrade],
    *,
    resolved: ResolvedMarketData,
) -> bytes:
    """Encode one batch of IR-swap trades as ``PriceVanillaSwapRequest`` bytes.

       An overnight float index (:func:`swap_ir_engine_rpc`) encodes the batch
       as ``PriceOisSwapRequest`` bytes instead (``OisSwap`` with an
       ``OvernightCoupons`` overnight leg), to be sent on ``PriceOisSwap``.

       The surrounding ``Pricing`` context (curves, index, options) is built
       once per batch from the caller's *resolved* market data via
       :func:`~quantra_orchestrator.pricing._translator.build_pricing_from_resolved`
    — faithful curves with the resolved quote values
       substituted in, not a canonical fixture. Each trade's ``swap``
       dict still overrides the per-trade levers (notional, fixed rate, swap
       type, dates) and the per-trade discount / forwarding curve references
       honour the resolved entity ids.

       The resolved graph reaches here by route-closure capture, not through
       the concurrency seam.
       Neutral translator failures are mapped onto the swap_ir 422 codes
       (``swap_ir_quote_resolution_failed`` / ``swap_ir_curve_resolution_failed``)
       so the catalog is unchanged. The return is a fully-finished
       FlatBuffers buffer ready for ``EngineClient.call``.
    """

    return pack_request(build_swap_ir_request_object(trades, resolved=resolved))


def build_swap_ir_request_object(
    trades: Sequence[IrSwapTrade],
    *,
    resolved: ResolvedMarketData,
) -> PriceVanillaSwapRequestT | PriceOisSwapRequestT:
    """The object-API request :func:`build_swap_ir_request` packs (see there)."""

    with mapped_translation_errors(resolved):
        _preflight_required_fixing(trades, resolved)
        overnight = forwarding_index_is_overnight(resolved)
        request: PriceVanillaSwapRequestT | PriceOisSwapRequestT = (
            PriceOisSwapRequestT() if overnight else PriceVanillaSwapRequestT()
        )
        # Per-period cashflows on both legs (decoded into ``IrSwapResult``),
        # unless the caller opted out (``include_flows: false``).
        request.includeFlows = resolved.include_flows
        request.pricing = build_pricing_from_resolved(resolved)
        discount_curve_id, forwarding_curve_id = _resolve_curve_refs(resolved)
        assert resolved.index is not None  # nosec B101 - forwarding_index_is_overnight checked it
        index_def = translate_index(resolved.index)
        float_frequency = float_leg_frequency(resolved)
        request.swaps = [
            _build_one_swap(
                trade,
                discount_curve_id=discount_curve_id,
                forwarding_curve_id=forwarding_curve_id,
                index_def=index_def,
                float_frequency=float_frequency,
                overnight=overnight,
            )
            for trade in trades
        ]
    return request


def _parse_date(value: object) -> date | None:
    """Parse a ``YYYY-MM-DD`` string into a ``date``; ``None`` if unparseable.

    Loose by design: a malformed / missing date simply skips the
    pre-flight rather than raising — the engine remains the backstop.
    """

    if isinstance(value, date):
        return value
    if not isinstance(value, str):
        return None
    try:
        return date.fromisoformat(value.strip())
    except ValueError:
        return None


def _preflight_required_fixing(trades: Sequence[IrSwapTrade], resolved: ResolvedMarketData) -> None:
    """422 ``missing_required_fixing`` for a seasoned swap whose index carries no fixings.

    A floating coupon whose accrual period started before ``as_of`` fixed in
    the past: its rate can only come from the index's historical ``fixings``,
    never from the curve. When the index carries none, the request cannot
    price and the caller is told which index needs them. When it carries
    some, the engine decides (a fixing still missing is reported by the
    engine with its exact date).
    """

    as_of = _parse_date(resolved.as_of)
    index = resolved.index
    if as_of is None or index is None:
        return
    if translate_index(index).fixings:
        return
    series = provenance_of(index)
    carries = (
        f"the index reads series {series['quote_id']!r}, which has no value up to "
        f"{as_of.isoformat()}, and carries no manual fixings"
        if series is not None
        else "the index carries none"
    )
    for trade in trades:
        body: Mapping[str, Any] = trade.swap or {}
        effective = _parse_date(body.get("effective_date"))
        if effective is None or effective >= as_of:
            continue
        raise EngineMissingFixingError(
            index=str(index.name),
            fixing_date=None,
            engine_detail=(
                f"The floating leg started on {effective.isoformat()}, before as_of "
                f"{as_of.isoformat()}: the coupons already fixed need the index's "
                f"historical fixings, and {carries}."
            ),
        )


def _resolve_curve_refs(resolved: ResolvedMarketData) -> tuple[str, str]:
    """Return ``(discount_curve_id, forwarding_curve_id)`` by role.

    The assembler tags the resolved curves with their role; this reads the
    discount + forwarding reference ids off :class:`ResolvedMarketData`'s role
    map, replacing the older positional convention. The forwarding role falls back
    to the discount curve (the EUR single-curve case reuses one curve for both).
    A role-less caller (no ``curve_roles``) falls back to the first translated
    curve so the path stays robust; ``build_pricing_from_resolved`` has already
    rejected the empty-curve case, so ``curves[0]`` is safe.
    """

    curves = resolved.curves
    discount_curve_id = resolved.curve_id_for_role(CurveRole.DISCOUNT) or (
        resolved_curve_id(curves[0])
    )
    forwarding_curve_id = resolved.curve_id_for_role(CurveRole.FORWARDING) or (
        resolved_curve_id(curves[1]) if len(curves) > 1 else discount_curve_id
    )
    return discount_curve_id, forwarding_curve_id


def decode_swap_ir_response(
    response_bytes: bytes,
    *,
    expected_count: int,
    overnight: bool = False,
) -> list[IrSwapResult]:
    """Decode one batch of ``PriceVanillaSwapResponse`` bytes into typed results.

    ``overnight`` reads a ``PriceOisSwapResponse`` (the ``PriceOisSwap`` reply
    to an overnight-index swap) instead; its rows carry the same ``npv`` /
    ``fair_rate`` / ``fair_spread`` / ``legs`` (``legs[1]`` = the overnight
    leg), so the result shape is identical.

    Pulls NPV / fair_rate / fair_spread out of each ``VanillaSwapResponse``
    and the per-leg NPVs + per-period cashflows out of its ``legs[]``
    (engine >= 0.10.0: ``legs[0]`` = fixed leg, ``legs[1]`` = floating leg,
    each a ``SwapLegResult`` whose ``flows`` vector the engine fills when
    the request set ``include_flows``).
    A response built without flows decodes to empty flow lists, so the
    path is back-compatible. Rejects a count mismatch (engine returned
    a different number of swaps than the orchestrator sent) with a
    ``ValueError`` — the route handler treats this as a generic
    engine-upstream failure via :func:`map_engine_client_error`.
    """

    if not response_bytes:
        msg = "decode_swap_ir_response: empty engine response."
        raise ValueError(msg)
    try:
        response: PriceVanillaSwapResponse | PriceOisSwapResponse = (
            PriceOisSwapResponse.GetRootAs(response_bytes, 0)
            if overnight
            else PriceVanillaSwapResponse.GetRootAs(response_bytes, 0)
        )
        actual = response.SwapsLength()
    except Exception as exc:
        msg = f"decode_swap_ir_response: malformed engine response ({exc})."
        raise ValueError(msg) from exc

    if actual != expected_count:
        msg = (
            "decode_swap_ir_response: engine returned "
            f"{actual} result(s), expected {expected_count}."
        )
        raise ValueError(msg)

    results: list[IrSwapResult] = []
    for i in range(actual):
        swap_response = response.Swaps(i)
        if swap_response is None:
            msg = f"decode_swap_ir_response: null swap result at index {i}."
            raise ValueError(msg)
        # Engine >= 0.10.0: one ``SwapLegResult`` per leg in request order
        # (``fixed_leg`` then ``floating_leg``); the per-leg ``*_npv`` /
        # ``*_bps`` / ``*_flows`` fields no longer exist.
        n_legs = swap_response.LegsLength()
        if n_legs != _VANILLA_SWAP_LEG_COUNT:
            msg = (
                "decode_swap_ir_response: engine returned "
                f"{n_legs} leg result(s) for swap {i}, expected {_VANILLA_SWAP_LEG_COUNT}."
            )
            raise ValueError(msg)
        fixed_leg = swap_response.Legs(0)
        floating_leg = swap_response.Legs(1)
        if fixed_leg is None or floating_leg is None:
            msg = f"decode_swap_ir_response: null leg result at index {i}."
            raise ValueError(msg)
        results.append(
            IrSwapResult(
                npv=float(swap_response.Npv()),
                leg_npvs=[
                    {"role": "fixed", "npv": float(fixed_leg.Npv())},
                    {"role": "floating", "npv": float(floating_leg.Npv())},
                ],
                extras={
                    # ``= null`` optionals since 0.10.0: absent when the leg's
                    # annuity is zero. Decode presence, never ``float(None)``.
                    "fair_rate": _decode_optional_float(swap_response.FairRate()),
                    "fair_spread": _decode_optional_float(swap_response.FairSpread()),
                },
                fixed_leg_flows=_decode_leg_flows(fixed_leg.FlowsLength, fixed_leg.Flows),
                floating_leg_flows=_decode_leg_flows(floating_leg.FlowsLength, floating_leg.Flows),
            )
        )
    return results


def decode_swap_ir_request_wire(request_bytes: bytes) -> dict[str, Any]:
    """Decode the EXACT transmitted request bytes into a readable JSON view.

    Reads the buffer with the generated FlatBuffers *reader*
    (``PriceVanillaSwapRequestT.InitFromPackedBuf`` -> ``Init`` walks the packed
    table) so the result is provably derived from the bytes that went on the
    wire — not a parallel re-pack of a separate object. The unpacked object is
    then rendered to a JSON-safe dict by the shared :func:`serialize_fb_object`,
    yielding the engine-native ``pricing`` (incl. the ``rates.indices`` registry
    where ESTR lives) / ``swaps`` / ``include_flows`` shape.

    Best-effort: a malformed buffer degrades to a marker dict, never raises —
    tracing must never disturb a price. This is the swap_ir wire decoder; other
    products add their own one-liner against their request root type and reuse
    :func:`serialize_fb_object` unchanged.
    """

    try:
        request: PriceVanillaSwapRequestT | PriceOisSwapRequestT = (
            PriceVanillaSwapRequestT.InitFromPackedBuf(request_bytes, 0)
        )
        if _is_ois_request(request):
            request = PriceOisSwapRequestT.InitFromPackedBuf(request_bytes, 0)
    except Exception as exc:  # tracing is best-effort — never raise
        return {"__undecodable__": True, "exc_type": type(exc).__name__}
    return serialize_fb_object(request)


def _is_ois_request(request: PriceVanillaSwapRequestT | PriceOisSwapRequestT) -> bool:
    """Whether a buffer read as ``PriceVanillaSwapRequest`` is really an OIS one.

    ``PriceVanillaSwapRequest`` and ``PriceOisSwapRequest`` share their slot
    layout down to the two legs, and swap_ir sends ``OvernightCoupons`` (only
    ever on ``PriceOisSwap``) exactly when the float index is overnight, so
    the second leg's coupon kind tells the two roots apart.
    """

    for entry in getattr(request, "swaps", None) or []:
        swap = getattr(entry, "vanillaSwap", None)
        leg = getattr(swap, "floatingLeg", None) if swap is not None else None
        if leg is not None and leg.couponsType == SwapCoupons.OvernightCoupons:
            return True
    return False


def _decode_optional_float(raw: float | None) -> float | None:
    """Decode a ``= null`` FlatBuffers double (``None`` when absent on the wire)."""

    return float(raw) if raw is not None else None


_FLOW_KIND_LABELS: Final[dict[int, str]] = {
    SwapFlowKind.Coupon: "Coupon",
    SwapFlowKind.NotionalExchange: "NotionalExchange",
}


def _decode_flow_kind(raw: int | None) -> str | None:
    """Map the trailing ``SwapLegFlow.kind`` enum (engine >= 0.10.0) to its label."""

    if raw is None:
        return None
    return _FLOW_KIND_LABELS.get(int(raw), str(raw))


def _decode_str(raw: bytes | None) -> str | None:
    """Decode a FlatBuffers string field (``bytes``/``None``) to ``str``/``None``."""

    if raw is None:
        return None
    return raw.decode("utf-8")


def _decode_one_flow(flow: SwapLegFlow) -> SwapFlow:
    """Map one engine ``SwapLegFlow`` table into the typed :class:`SwapFlow`.

    Mirrors the FlatBuffers field names one-for-one. String fields come back
    as ``bytes`` (or ``None`` when absent) and are decoded to ``str``; the
    numeric fields carry their schema defaults when unset so an empty coupon
    never raises.
    """

    # Engine 0.5.0 (#119) dropped ``has_cms_swap_rate`` — presence of
    # ``cms_swap_rate`` alone carries the flag and the accessor returns
    # ``None`` when absent (non-CMS coupons).
    cms_raw = flow.CmsSwapRate()
    has_cms = cms_raw is not None

    return SwapFlow(
        payment_date=_decode_str(flow.PaymentDate()),
        accrual_start_date=_decode_str(flow.AccrualStartDate()),
        accrual_end_date=_decode_str(flow.AccrualEndDate()),
        amount=float(flow.Amount()),
        accrual_year_fraction=float(flow.AccrualYearFraction()),
        gearing=float(flow.Gearing()),
        discount=float(flow.Discount()),
        present_value=float(flow.PresentValue()),
        fixing_date=_decode_str(flow.FixingDate()),
        index_fixing=float(flow.IndexFixing()),
        has_cms_swap_rate=has_cms,
        cms_swap_rate=float(cms_raw) if cms_raw is not None else 0.0,
        spread=float(flow.Spread()),
        rate=float(flow.Rate()),
        kind=_decode_flow_kind(flow.Kind()),
    )


def _decode_leg_flows(
    length_fn: Callable[[], int],
    flow_at: Callable[[int], SwapLegFlow | None],
) -> list[SwapFlow]:
    """Decode one leg's ``[SwapLegFlow]`` vector into typed :class:`SwapFlow`.

    ``length_fn`` / ``flow_at`` are the generated accessor pair
    (``FixedLegFlowsLength`` / ``FixedLegFlows`` or the floating equivalents).
    Returns an empty list when the engine omitted flows (e.g. a response built
    without ``include_flows``), so the path stays safe / back-compatible. A
    ``None`` entry inside a non-empty vector is skipped defensively.
    """

    return [_decode_one_flow(flow) for j in range(length_fn()) if (flow := flow_at(j)) is not None]


async def price_swap_ir_batch(
    engine: EngineClient,
    batch: EngineBatch[IrSwapTrade],
    *,
    resolved: ResolvedMarketData,
) -> Sequence[IrSwapResult]:
    """The per-product translator injected into the ``execute`` runner.

    One ``EngineClient.call`` per batch; the runner fans out one
    batch per :class:`ConcurrencyPolicy.plan` entry. Today's
    ``OneTradePerCall`` policy emits one batch per trade. ``resolved`` is the
    route-captured :class:`ResolvedMarketData` the route's
    ``price_batch`` lambda binds; it carries the faithful curves / quotes the
    request is assembled from.
    """

    request_bytes = build_swap_ir_request(batch.trades, resolved=resolved)
    rpc = swap_ir_engine_rpc(resolved)
    response_bytes = await engine.call(rpc, request_bytes)
    return decode_swap_ir_response(
        response_bytes,
        expected_count=len(batch.trades),
        overnight=rpc is SWAP_IR_OIS_ENGINE_RPC,
    )


async def price_swap_ir_bundle(
    engine: EngineClient,
    items: Sequence[BundleItem[IrSwapTrade]],
    *,
    max_trades: int | None = None,
    max_concurrency: int = DEFAULT_MAX_CONCURRENCY,
) -> list[IrSwapResult]:
    """Price IR swaps on several resolved markets, sharing engine requests.

    Each item carries its own :class:`ResolvedMarketData` (curves, float index).
    Markets that can share a request (same RPC: IBOR vs overnight swaps never
    do; no id defined two different ways) are merged
    (:mod:`~quantra_orchestrator.pricing.market_bundle`); every swap keeps the
    curve and index references of its own market. Results come back in input
    order. A request holding one market is byte-identical to
    :func:`build_swap_ir_request`'s.
    """

    def build(trades: Sequence[IrSwapTrade], market: ResolvedMarketData) -> tuple[EngineRpc, Any]:
        return swap_ir_engine_rpc(market), build_swap_ir_request_object(trades, resolved=market)

    return await price_bundle(
        engine,
        items,
        build=build,
        trades_attr="swaps",
        pack=pack_request,
        decode=lambda data, count, rpc: decode_swap_ir_response(
            data, expected_count=count, overnight=rpc is SWAP_IR_OIS_ENGINE_RPC
        ),
        max_trades=max_trades,
        max_concurrency=max_concurrency,
    )


_SWAP_KEYS: Final[tuple[str, ...]] = (
    "notional",
    "fixed_rate",
    "swap_type",
    "effective_date",
    "termination_date",
    "fixed_leg",
    "floating_leg",
    # Not trade inputs: the saved trade's market references and storage markers.
    "pricing",
    "seed_example",
    "local_id",
    "name",
    "description",
)
_FIXED_LEG_KEYS: Final[tuple[str, ...]] = (
    "day_counter",
    "payment_convention",
    "schedule",
    "payment_lag",
)
_FLOATING_LEG_KEYS: Final[tuple[str, ...]] = (
    "spread",
    "day_counter",
    "payment_convention",
    "schedule",
    "payment_lag",
    "averaging_method",
    "lookback_days",
    "lockout_days",
    "apply_observation_shift",
)
_SCHEDULE_KEYS: Final[tuple[str, ...]] = (
    "calendar",
    "frequency",
    "convention",
    "termination_date_convention",
    "date_generation_rule",
    "end_of_month",
    # Echoed by the portal; the trade-level dates are the ones used.
    "effective_date",
    "termination_date",
)


@dataclass(frozen=True, slots=True)
class FixedLegDefaults:
    """Market-defined fixed-leg conventions (e.g. from a swaption's swap index)."""

    frequency: int
    day_counter: int
    calendar: int


def _build_one_swap(
    trade: IrSwapTrade,
    *,
    discount_curve_id: str,
    forwarding_curve_id: str,
    index_def: IndexDefT,
    float_frequency: int | None,
    overnight: bool = False,
) -> PriceVanillaSwapT | PriceOisSwapT:
    """Map one :class:`IrSwapTrade` to a ``PriceVanillaSwap`` / ``PriceOisSwap`` FB graph."""

    body: Mapping[str, Any] = trade.swap or {}
    reject_unknown_keys(body, _SWAP_KEYS, product=_PRODUCT)
    _require_trade_fields(body, _REQUIRED_SWAP_FIELDS, product=_PRODUCT)
    underlying = build_underlying_swap(
        body,
        product=_PRODUCT,
        rate_key="fixed_rate",
        discount_curve_id=discount_curve_id,
        forwarding_curve_id=forwarding_curve_id,
        index_def=index_def,
        float_frequency=float_frequency,
        overnight=overnight,
    )
    if isinstance(underlying, OisSwapT):
        price_ois = PriceOisSwapT()
        price_ois.oisSwap = underlying
        return price_ois
    price_swap = PriceVanillaSwapT()
    price_swap.vanillaSwap = underlying
    return price_swap


def build_underlying_swap(
    body: Mapping[str, Any],
    *,
    product: str,
    rate_key: str,
    discount_curve_id: str,
    forwarding_curve_id: str,
    index_def: IndexDefT,
    float_frequency: int | None,
    overnight: bool,
    fixed_defaults: FixedLegDefaults | None = None,
) -> VanillaSwapT | OisSwapT:
    """Build a fixed-vs-floating swap from a trade body (swap and swaption underlying).

    Conventions (engine enum names; unknown names, wrong JSON types and
    unknown keys are the 422 ``invalid_trade_field``):

    * required: ``notional`` (> 0), the fixed rate (``rate_key``, a decimal),
      ``swap_type`` (``Payer`` pays fixed / ``Receiver``), ``effective_date`` <
      ``termination_date``; ``fixed_leg.day_counter`` and
      ``fixed_leg.schedule.frequency`` unless ``fixed_defaults`` supplies the
      market's (a swaption on a standard swap index);
    * from the float index unless stated: both legs' schedule ``calendar``, the
      floating ``frequency`` (index tenor; Annual for an overnight index) and,
      on an IBOR leg, the floating ``day_counter``;
    * other defaults: business-day conventions ModifiedFollowing, rule
      Forward, no end of month, ``payment_lag`` 0 (overnight swaps only);
    * overnight legs: ``averaging_method`` (Compound), ``lookback_days``,
      ``lockout_days`` (0), ``apply_observation_shift`` (false).

    ``currency`` = the index currency on both legs (the engine rejects a
    floating leg in another currency).
    """

    notional = read_number(body, "notional", product=product, positive=True)
    fixed_rate = read_rate(body, rate_key, None, product=product)
    effective_date = read_date(body, "effective_date", product=product)
    termination_date = read_date(body, "termination_date", product=product)
    check_dates_ordered(
        effective_date,
        termination_date,
        product=product,
        start_field="effective_date",
        end_field="termination_date",
    )
    fixed_side, float_side = pay_receive_sides(read_swap_type(body, product=product))

    fixed_body = read_object(body, "fixed_leg", product=product)
    floating_body = read_object(body, "floating_leg", product=product)
    reject_unknown_keys(fixed_body, _FIXED_LEG_KEYS, product=product, path="fixed_leg.")
    reject_unknown_keys(floating_body, _FLOATING_LEG_KEYS, product=product, path="floating_leg.")
    fixed_schedule_body = read_object(fixed_body, "schedule", product=product, path="fixed_leg.")
    floating_schedule_body = read_object(
        floating_body, "schedule", product=product, path="floating_leg."
    )
    reject_unknown_keys(
        fixed_schedule_body, _SCHEDULE_KEYS, product=product, path="fixed_leg.schedule."
    )
    reject_unknown_keys(
        floating_schedule_body, _SCHEDULE_KEYS, product=product, path="floating_leg.schedule."
    )
    index_calendar = int(index_def.calendar)
    if fixed_defaults is None:
        fixed_frequency = require_enum(
            fixed_schedule_body, "frequency", Frequency, product=product, path="fixed_leg.schedule."
        )
        fixed_day_counter = require_enum(
            fixed_body, "day_counter", DayCounter, product=product, path="fixed_leg."
        )
        fixed_calendar = index_calendar
    else:
        fixed_frequency = read_enum(
            fixed_schedule_body,
            "frequency",
            Frequency,
            fixed_defaults.frequency,
            product=product,
            path="fixed_leg.schedule.",
        )
        fixed_day_counter = read_enum(
            fixed_body,
            "day_counter",
            DayCounter,
            fixed_defaults.day_counter,
            product=product,
            path="fixed_leg.",
        )
        fixed_calendar = fixed_defaults.calendar
    fixed_schedule = read_schedule(
        fixed_schedule_body,
        effective_date=effective_date,
        termination_date=termination_date,
        defaults=_leg_schedule_defaults(fixed_frequency, fixed_calendar),
        product=product,
        path="fixed_leg.schedule.",
    )
    if float_frequency is None and floating_schedule_body.get("frequency") is None:
        raise InvalidTradeFieldError(
            product=product,
            field="floating_leg.schedule.frequency",
            value=None,
            reason=(
                "the index tenor has no standard payment frequency; state the floating "
                "schedule frequency."
            ),
        )
    floating_schedule = read_schedule(
        floating_schedule_body,
        effective_date=effective_date,
        termination_date=termination_date,
        defaults=_leg_schedule_defaults(
            float_frequency if float_frequency is not None else Frequency.Annual,
            index_calendar,
        ),
        product=product,
        path="floating_leg.schedule.",
    )
    if overnight and floating_body.get("day_counter") is not None:
        raise InvalidTradeFieldError(
            product=product,
            field="floating_leg.day_counter",
            value=floating_body.get("day_counter"),
            reason=(
                "an overnight-index floating leg accrues on the index's own day count; "
                "the leg day counter is not used, so it cannot be set."
            ),
        )

    leg_currency = str(index_def.currency)
    fixed_leg = _build_fixed_leg(
        side=fixed_side,
        currency=leg_currency,
        notional=notional,
        rate=fixed_rate,
        schedule=fixed_schedule,
        discount_curve_id=discount_curve_id,
        day_counter=fixed_day_counter,
        payment_convention=_read_payment_convention(fixed_body, path="fixed_leg.", product=product),
    )
    floating_leg = _build_floating_leg(
        side=float_side,
        currency=leg_currency,
        notional=notional,
        index_id=str(index_def.id),
        schedule=floating_schedule,
        discount_curve_id=discount_curve_id,
        forwarding_curve_id=forwarding_curve_id,
        overnight=overnight,
        spread=read_rate(floating_body, "spread", 0.0, product=product, path="floating_leg."),
        day_counter=read_enum(
            floating_body,
            "day_counter",
            DayCounter,
            int(index_def.dayCounter),
            product=product,
            path="floating_leg.",
        ),
        payment_convention=_read_payment_convention(
            floating_body, path="floating_leg.", product=product
        ),
    )

    if overnight:
        coupons = floating_leg.coupons
        assert isinstance(coupons, OvernightCouponsT)  # nosec B101 - built above
        _apply_overnight_conventions(coupons, floating_body, product=product)
        for leg, leg_body, path in (
            (fixed_leg, fixed_body, "fixed_leg."),
            (floating_leg, floating_body, "floating_leg."),
        ):
            leg.paymentCalendar = leg.schedule.calendar
            leg.paymentLag = read_int(
                leg_body, "payment_lag", 0, product=product, path=path, minimum=0
            )
        ois = OisSwapT()
        ois.fixedLeg = fixed_leg
        ois.overnightLeg = floating_leg
        return ois

    for leg_body, path in ((fixed_body, "fixed_leg."), (floating_body, "floating_leg.")):
        if leg_body.get("payment_lag") not in (None, 0):
            raise InvalidTradeFieldError(
                product=product,
                field=f"{path}payment_lag",
                value=leg_body.get("payment_lag"),
                reason="a payment lag is only supported on an overnight-index swap.",
            )
    for key in ("averaging_method", "lookback_days", "lockout_days", "apply_observation_shift"):
        if floating_body.get(key) is not None:
            raise InvalidTradeFieldError(
                product=product,
                field=f"floating_leg.{key}",
                value=floating_body.get(key),
                reason="an overnight-coupon parameter; this swap's index is IBOR.",
            )
    swap = VanillaSwapT()
    swap.fixedLeg = fixed_leg
    swap.floatingLeg = floating_leg
    return swap


def _apply_overnight_conventions(
    coupons: OvernightCouponsT, floating_body: Mapping[str, Any], *, product: str
) -> None:
    path = "floating_leg."
    coupons.averagingMethod = read_enum(
        floating_body,
        "averaging_method",
        RateAveragingType,
        RateAveragingType.Compound,
        product=product,
        path=path,
    )
    coupons.lookbackDays = read_int(
        floating_body, "lookback_days", 0, product=product, path=path, minimum=0
    )
    coupons.lockoutDays = read_int(
        floating_body, "lockout_days", 0, product=product, path=path, minimum=0
    )
    coupons.applyObservationShift = read_bool(
        floating_body, "apply_observation_shift", False, product=product, path=path
    )


_PRODUCT: Final[str] = "swap_ir"


def _leg_schedule_defaults(frequency: int, calendar: int) -> ScheduleDefaults:
    """Leg schedule defaults: the index calendar, ModifiedFollowing, rule Forward.

    Every key is overridable per leg (``fixed_leg.schedule.*`` /
    ``floating_leg.schedule.*``).
    """

    return ScheduleDefaults(
        calendar=calendar,
        frequency=frequency,
        convention=BusinessDayConvention.ModifiedFollowing,
        termination_date_convention=BusinessDayConvention.ModifiedFollowing,
        date_generation_rule=DateGenerationRule.Forward,
    )


def _read_payment_convention(
    leg_body: Mapping[str, Any], *, path: str, product: str = "swap_ir"
) -> int:
    return read_enum(
        leg_body,
        "payment_convention",
        BusinessDayConvention,
        BusinessDayConvention.ModifiedFollowing,
        product=product,
        path=path,
    )


def read_swap_type(body: Mapping[str, Any], *, product: str) -> str:
    """``swap_type``: REQUIRED, ``Payer`` (pays fixed) or ``Receiver``, case-insensitive.

    Absent or anything else is the 422 ``invalid_trade_field``: a missing or
    misspelt direction used to price as a payer silently.
    """

    value = body.get("swap_type")
    if isinstance(value, str) and value.lower() in ("payer", "receiver"):
        return value
    raise InvalidTradeFieldError(
        product=product,
        field="swap_type",
        value=value,
        reason="expected Payer or Receiver.",
        allowed=["Payer", "Receiver"],
    )


def _build_fixed_leg(
    *,
    side: int,
    currency: str,
    notional: float,
    rate: float,
    schedule: ScheduleT,
    discount_curve_id: str,
    day_counter: int = DayCounter.Thirty360,
    payment_convention: int = BusinessDayConvention.ModifiedFollowing,
) -> SwapLegT:
    """A ``SwapLeg`` carrying ``FixedCoupons{rate}`` (default Thirty360, MF payments).

    No ``forwarding_curve``: the engine rejects one on a fixed leg (400).
    """

    coupons = FixedCouponsT()
    coupons.rate = rate

    leg = SwapLegT()
    leg.payReceive = side
    leg.currency = currency
    leg.notional = notional
    leg.schedule = schedule
    leg.dayCounter = day_counter
    leg.paymentConvention = payment_convention
    leg.couponsType = SwapCoupons.FixedCoupons
    leg.coupons = coupons
    leg.discountingCurve = discount_curve_id
    return leg


def _build_floating_leg(
    *,
    side: int,
    currency: str,
    notional: float,
    index_id: str,
    schedule: ScheduleT,
    discount_curve_id: str,
    forwarding_curve_id: str,
    overnight: bool = False,
    spread: float = 0.0,
    day_counter: int = DayCounter.Actual360,
    payment_convention: int = BusinessDayConvention.ModifiedFollowing,
) -> SwapLegT:
    """A ``SwapLeg`` carrying ``IborCoupons{index, spread}`` (default Actual360, MF).

    ``fixing_days`` is left absent (= the index's own fixing days, the 0.10.0
    contract); ``in_arrears`` stays ``false``.

    With ``overnight`` the leg carries ``OvernightCoupons`` instead
    (:func:`build_overnight_coupons`) and no ``day_counter``: the engine
    accepts but does not read it there (the index's own day count accrues).
    """

    leg = SwapLegT()
    leg.payReceive = side
    leg.currency = currency
    leg.notional = notional
    leg.schedule = schedule
    leg.paymentConvention = payment_convention
    if overnight:
        leg.couponsType = SwapCoupons.OvernightCoupons
        leg.coupons = build_overnight_coupons(index_id, spread=spread)
    else:
        coupons = IborCouponsT()
        coupons.index = build_index_ref(index_id)
        coupons.spread = spread
        leg.dayCounter = day_counter
        leg.couponsType = SwapCoupons.IborCoupons
        leg.coupons = coupons
    leg.discountingCurve = discount_curve_id
    leg.forwardingCurve = forwarding_curve_id
    return leg


def build_overnight_coupons(index_id: str, *, spread: float = 0.0) -> OvernightCouponsT:
    """``OvernightCoupons{index, spread}`` with QuantLib's plain-OIS conventions.

    Engine >= 0.10.0 (``docs/http-api.md`` § "Swap legs"): ``averaging_method``
    / ``lookback_days`` / ``lockout_days`` / ``apply_observation_shift`` are
    presence-required, ``telescopic_value_dates`` defaults to ``false``. The
    orchestrator's ``/v1`` swap body carries none of them, so they take the
    ``QuantLib::OvernightIndexedSwap`` defaults: daily compounding, no
    lookback, no lockout, no observation shift (stated explicitly on the wire).
    """

    coupons = OvernightCouponsT()
    coupons.index = build_index_ref(index_id)
    coupons.spread = spread
    coupons.averagingMethod = RateAveragingType.Compound
    coupons.lookbackDays = 0
    coupons.lockoutDays = 0
    coupons.applyObservationShift = False
    return coupons


def pay_receive_sides(swap_type_label: str) -> tuple[int, int]:
    """Map the ``/v1`` ``swap_type`` label to ``(fixed_leg, floating_leg)`` sides.

    Engine converter rule: ``Payer`` means the party pays the fixed leg
    (``Pay``) and receives the floating leg (``Receive``); ``Receiver`` is the
    inverse. Anything that is not ``"receiver"`` (case-insensitive) is Payer —
    the pre-0.10.0 ``SwapType`` default the orchestrator always applied.
    """

    if swap_type_label.lower() == "receiver":
        return PayReceive.Receive, PayReceive.Pay
    return PayReceive.Pay, PayReceive.Receive


__all__ = [
    "SWAP_IR_ENGINE_RPC",
    "SWAP_IR_OIS_ENGINE_RPC",
    "FixedLegDefaults",
    "build_overnight_coupons",
    "build_swap_ir_request",
    "build_underlying_swap",
    "decode_swap_ir_request_wire",
    "decode_swap_ir_response",
    "mapped_translation_errors",
    "pay_receive_sides",
    "price_swap_ir_batch",
    "swap_ir_engine_rpc",
]
