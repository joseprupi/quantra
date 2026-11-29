"""Engine wire-layer for the bonds pricing paths (fixed + floating).

Six callables, structurally identical to the swap_ir / swaption
``engine_io`` modules (the per-product split) — one trio per
variant:

* :func:`build_fixed_bond_request` / :func:`build_floating_bond_request`
  — turn one :class:`EngineBatch[FixedBondTrade | FloatingBondTrade]`
  into the FlatBuffers payload the engine expects on the matching
  RPC.
* :func:`decode_fixed_bond_response` / :func:`decode_floating_bond_response`
  — turn the engine's response bytes (``PriceFixedRateBondResponse``
  / ``PriceFloatingRateBondResponse`` flatbuffer roots) into a typed
  result sequence (one per trade in the batch, in input order).
* :func:`price_fixed_bond_batch` / :func:`price_floating_bond_batch`
  — the per-product translators the concurrency seam's
  :func:`execute` runner injects via its ``price_batch=`` parameter.

A later revision flips this module from a JSON-over-bytes placeholder to
real FlatBuffers encoding via the vendored bindings. The
orchestrator's API surface (``FixedBondTrade.bond`` /
``FloatingBondTrade.bond`` body — loose JSONB) stays
intentionally schema-light; this module fills in the schema-level
detail (canonical curve + helper conventions + Yield block; for
floating bonds also a Black-Ibor coupon pricer) using sensible
defaults from :mod:`quantra_orchestrator.pricing._fb_helpers`.

Trade-body keys honored (both variants):

* ``face_amount`` (float, default 100) — bond face / notional.
* ``settlement_days`` (int, default 2).
* ``redemption`` (float, default 100) — final-redemption percent.
* ``issue_date`` (YYYY-MM-DD, **required**).
* ``effective_date`` / ``termination_date`` — schedule first / last
  cashflow dates, **required**. A missing/empty required economic
  field raises a 422 ``bond_missing_trade_fields`` — the wire layer
  never silently substitutes a fixture bond for the caller's trade.

Optional conventions (both variants; engine enum names; an unknown name or a
wrong JSON type is the 422 ``invalid_trade_field``, never a silent fallback):

* ``frequency`` / ``calendar`` / ``convention`` / ``termination_date_convention``
  / ``date_generation_rule`` / ``end_of_month`` — the coupon schedule.
* ``accrual_day_counter`` / ``payment_convention``.
* ``yield: {day_counter, compounding, frequency}`` — the convention the yield,
  durations and convexity are reported in (default Actual360 / Compounded /
  Annual).

Defaults (= what the wire always carried, so a body without the keys prices
exactly as before): fixed — Annual / TARGET / Unadjusted / Unadjusted /
Backward / no EOM, ActualActual accrual, Unadjusted payments; floating — the
index-tenor coupon frequency / TARGET / ModifiedFollowing / ModifiedFollowing /
Forward / no EOM, Actual360 accrual, ModifiedFollowing payments.

Fixed-only:

* ``coupon_rate`` (float, **required**) — coupon rate.
  the canonical flat-body key for the fixed-rate bond coupon is
  ``coupon_rate`` (the descriptive name the portal sends).

Floating-only:

* ``spread`` (float, **required**; decimal, 0.001 = 10 bp) — leg spread.
* ``fixing_days`` (int, default 2).
* ``in_arrears`` (bool, default False).

The RPC names are :attr:`EngineRpc.PRICE_FIXED_RATE_BOND` /
:attr:`EngineRpc.PRICE_FLOATING_RATE_BOND` — the canonical entries
in the engine's ``rpc_service QuantraServer`` block (mapped
the plan-level placeholder names ``PRICE_BOND_FIXED`` /
``PRICE_BOND_FLOATING`` to these enums).
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from typing import Any, Final

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import (
    BusinessDayConvention,
)
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.DateGenerationRule import (
    DateGenerationRule,
)
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.FixedRateBond import FixedRateBondT
from quantra_common.engine_client._generated.quantra.FloatingRateBond import FloatingRateBondT
from quantra_common.engine_client._generated.quantra.Flow import Flow
from quantra_common.engine_client._generated.quantra.FlowsWrapper import FlowsWrapperT
from quantra_common.engine_client._generated.quantra.IndexDef import IndexDefT
from quantra_common.engine_client._generated.quantra.IndexType import IndexType
from quantra_common.engine_client._generated.quantra.PriceFixedRateBond import (
    PriceFixedRateBondT,
)
from quantra_common.engine_client._generated.quantra.PriceFixedRateBondRequest import (
    PriceFixedRateBondRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceFixedRateBondResponse import (
    PriceFixedRateBondResponse,
)
from quantra_common.engine_client._generated.quantra.PriceFloatingRateBond import (
    PriceFloatingRateBondT,
)
from quantra_common.engine_client._generated.quantra.PriceFloatingRateBondRequest import (
    PriceFloatingRateBondRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceFloatingRateBondResponse import (
    PriceFloatingRateBondResponse,
)
from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_orchestrator.pricing._fb_helpers import (
    CANONICAL_COUPON_PRICER_ID,
    build_index_ref,
)
from quantra_orchestrator.pricing._trade_fields import (
    InvalidTradeFieldError,
    ScheduleDefaults,
    check_dates_ordered,
    read_bool,
    read_date,
    read_enum,
    read_int,
    read_number,
    read_rate,
    read_schedule,
    read_yield,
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
    resolved_curve_id,
    translate_index,
)
from quantra_orchestrator.pricing.bonds.errors import (
    BondCurveResolutionFailedError,
    BondMissingTradeFieldsError,
    BondQuoteResolutionFailedError,
)
from quantra_orchestrator.pricing.bonds.models import (
    FixedBondResult,
    FixedBondTrade,
    FloatingBondResult,
    FloatingBondTrade,
)
from quantra_orchestrator.pricing.concurrency import DEFAULT_MAX_CONCURRENCY, EngineBatch
from quantra_orchestrator.pricing.errors import map_generic_translation_error
from quantra_orchestrator.pricing.market_bundle import BundleItem, pack_request, price_bundle
from quantra_orchestrator.tracing.stages import serialize_fb_object

FIXED_BOND_ENGINE_RPC: Final[EngineRpc] = EngineRpc.PRICE_FIXED_RATE_BOND
FLOATING_BOND_ENGINE_RPC: Final[EngineRpc] = EngineRpc.PRICE_FLOATING_RATE_BOND

_DEFAULT_FACE: Final[float] = 100.0
_DEFAULT_SETTLEMENT_DAYS: Final[int] = 2
_DEFAULT_REDEMPTION: Final[float] = 100.0

# Economic fields with NO sensible market-convention default. Historically a
# missing key here silently priced a fixture bond (5 % coupon, 2024→2029
# schedule) — a silent default. Now a hard 422
# ``bond_missing_trade_fields`` per field.
_REQUIRED_FIXED_BOND_FIELDS: Final[tuple[str, ...]] = (
    "coupon_rate",
    "issue_date",
    "effective_date",
    "termination_date",
)
# ``spread`` joined the required set: a missing spread used to price a 10 bp
# fixture spread (``0.001``) the caller never stated.
_REQUIRED_FLOATING_BOND_FIELDS: Final[tuple[str, ...]] = (
    "spread",
    "issue_date",
    "effective_date",
    "termination_date",
)


# The fixed-rate bond schedule the wire layer always used; every key is now
# overridable from the trade body (``frequency``, ``calendar``, ...).
_FIXED_BOND_SCHEDULE_DEFAULTS: Final[ScheduleDefaults] = ScheduleDefaults(
    calendar=Calendar.TARGET,
    frequency=Frequency.Annual,
    convention=BusinessDayConvention.Unadjusted,
    termination_date_convention=BusinessDayConvention.Unadjusted,
    date_generation_rule=DateGenerationRule.Backward,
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
        raise BondMissingTradeFieldsError(product=product, missing_fields=missing)


def _pricing_from_resolved(
    resolved: ResolvedMarketData, *, include_coupon_pricer: bool = False
) -> PricingT:
    """Build the ``Pricing`` graph faithfully, mapping translator errors to bond 422s.

    The neutral translator failures are mapped onto the
    bonds error codes (``bond_quote_resolution_failed`` /
    ``bond_curve_resolution_failed``) so the catalog is unchanged. ``bonds``
    always asks for ``bond_pricing_details`` (the decode surface reports
    duration / convexity); floating additionally needs the coupon pricer.
    """

    with _mapped_translation_errors(resolved, product="bonds"):
        return build_pricing_from_resolved(
            resolved,
            bond_pricing_details=True,
            include_coupon_pricer=include_coupon_pricer,
        )


@contextmanager
def _mapped_translation_errors(resolved: ResolvedMarketData, *, product: str) -> Iterator[None]:
    """Map translation failures to the bond 422s."""

    try:
        yield
    except QuoteResolutionError as exc:
        raise BondQuoteResolutionFailedError(
            missing_canonical_ids=exc.missing_canonical_ids,
            as_of=resolved.as_of,
        ) from exc
    except TranslationError as exc:
        generic = map_generic_translation_error(exc, product=product)
        if generic is not None:
            raise generic from exc
        raise BondCurveResolutionFailedError(
            reason=str(getattr(exc, "reason", exc)), details=getattr(exc, "details", None)
        ) from exc


def _discount_curve_id(resolved: ResolvedMarketData) -> str:
    """Resolved discount-curve id by role, falling back to the first curve."""

    return resolved.curve_id_for_role(CurveRole.DISCOUNT) or resolved_curve_id(resolved.curves[0])


def build_fixed_bond_request(
    trades: Sequence[FixedBondTrade],
    *,
    resolved: ResolvedMarketData,
) -> bytes:
    """Encode one batch of fixed-rate bond trades as ``PriceFixedRateBondRequest``.

    The ``Pricing`` context is built faithfully from the caller's resolved
    discount curve + quotes, not a canonical fixture; the
    per-trade ``discountingCurve`` ref honours the resolved entity id by
    role. The resolved graph reaches here by route-closure capture.
    """

    return pack_request(build_fixed_bond_request_object(trades, resolved=resolved))


def build_fixed_bond_request_object(
    trades: Sequence[FixedBondTrade],
    *,
    resolved: ResolvedMarketData,
) -> PriceFixedRateBondRequestT:
    """The object-API request :func:`build_fixed_bond_request` packs."""

    request = PriceFixedRateBondRequestT()
    request.pricing = _pricing_from_resolved(resolved)
    discount_curve_id = _discount_curve_id(resolved)
    request.bonds = [
        _build_one_fixed_bond(trade, discount_curve_id=discount_curve_id) for trade in trades
    ]
    return request


def build_floating_bond_request(
    trades: Sequence[FloatingBondTrade],
    *,
    resolved: ResolvedMarketData,
) -> bytes:
    """Encode one batch of floating-rate bond trades as ``PriceFloatingRateBondRequest``.

    Built faithfully from the caller's resolved discount + projection curves,
    the resolved projection index, and quotes. The pricing
    context additionally carries the default zero-vol Black-Ibor ``CouponPricer``
    the engine's floating-bond pricer requires (pure config, not a discarded
    resolved input). The per-trade ``discountingCurve`` / ``forwardingCurve`` /
    ``index`` refs honour the resolved discount / projection / index ids by
    role, never ``CANONICAL_*``.
    """

    return pack_request(build_floating_bond_request_object(trades, resolved=resolved))


def build_floating_bond_request_object(
    trades: Sequence[FloatingBondTrade],
    *,
    resolved: ResolvedMarketData,
) -> PriceFloatingRateBondRequestT:
    """The object-API request :func:`build_floating_bond_request` packs."""

    request = PriceFloatingRateBondRequestT()
    request.pricing = _pricing_from_resolved(resolved, include_coupon_pricer=True)
    discount_curve_id = _discount_curve_id(resolved)
    projection_curve_id = resolved.curve_id_for_role(CurveRole.PROJECTION) or discount_curve_id
    with _mapped_translation_errors(resolved, product="bonds_floating"):
        _ = resolved.forwarding_index_id  # 422 when no index was resolved
        assert resolved.index is not None  # nosec B101 - checked on the line above
        index_def = translate_index(resolved.index)
        float_frequency = float_leg_frequency(resolved)
    request.bonds = [
        _build_one_floating_bond(
            trade,
            discount_curve_id=discount_curve_id,
            projection_curve_id=projection_curve_id,
            index_def=index_def,
            float_frequency=float_frequency,
        )
        for trade in trades
    ]
    return request


_FLOW_TYPES: Final[dict[int, str]] = {
    Flow.FlowInterest: "FlowInterest",
    Flow.FlowPastInterest: "FlowPastInterest",
    Flow.FlowNotional: "FlowNotional",
}


def decode_bond_flows(bond_response: Any) -> list[dict[str, Any]]:  # noqa: ANN401 -- FB table
    """The bond's cash flows as the engine's JSON API writes them.

    ``[{"flow_type": "FlowInterest" | "FlowPastInterest" | "FlowNotional",
    "flow": {...}}]``: an interest flow has ``amount``, ``fixing_date``,
    ``accrual_start_date``, ``accrual_end_date`` (its payment date),
    ``discount``, ``rate``, ``price``; a notional flow ``date``, ``amount``,
    ``discount``, ``price``. Amounts are what the holder receives.
    """

    out: list[dict[str, Any]] = []
    for j in range(bond_response.FlowsLength()):
        wrapper = FlowsWrapperT.InitFromObj(bond_response.Flows(j))
        name = _FLOW_TYPES.get(int(wrapper.flowType))
        if name is None or wrapper.flow is None:
            continue
        flow: dict[str, Any] = {}
        for key, raw in vars(wrapper.flow).items():
            flow[_snake(key)] = raw.decode() if isinstance(raw, bytes) else raw
        out.append({"flow_type": name, "flow": flow})
    return out


def _snake(name: str) -> str:
    return "".join(f"_{c.lower()}" if c.isupper() else c for c in name)


def decode_fixed_bond_response(
    response_bytes: bytes,
    *,
    expected_count: int,
) -> list[FixedBondResult]:
    """Decode ``PriceFixedRateBondResponse`` bytes into typed results."""

    if not response_bytes:
        msg = "decode_fixed_bond_response: empty engine response."
        raise ValueError(msg)
    try:
        response = PriceFixedRateBondResponse.GetRootAs(response_bytes, 0)
        actual = response.BondsLength()
    except Exception as exc:
        msg = f"decode_fixed_bond_response: malformed engine response ({exc})."
        raise ValueError(msg) from exc

    if actual != expected_count:
        msg = (
            "decode_fixed_bond_response: engine returned "
            f"{actual} result(s), expected {expected_count}."
        )
        raise ValueError(msg)

    results: list[FixedBondResult] = []
    for i in range(actual):
        bond_response = response.Bonds(i)
        if bond_response is None:
            msg = f"decode_fixed_bond_response: null bond result at index {i}."
            raise ValueError(msg)
        results.append(
            FixedBondResult(
                npv=float(bond_response.Npv()),
                clean_price=float(bond_response.CleanPrice()),
                dirty_price=float(bond_response.DirtyPrice()),
                accrued=float(bond_response.AccruedAmount()),
                yield_to_maturity=float(bond_response.Yield()),
                extras={
                    "accrued_days": float(bond_response.AccruedDays()),
                    "macaulay_duration": float(bond_response.MacaulayDuration()),
                    "modified_duration": float(bond_response.ModifiedDuration()),
                    "convexity": float(bond_response.Convexity()),
                    "bps": float(bond_response.Bps()),
                },
                cashflows=decode_bond_flows(bond_response),
            )
        )
    return results


def decode_floating_bond_response(
    response_bytes: bytes,
    *,
    expected_count: int,
) -> list[FloatingBondResult]:
    """Decode ``PriceFloatingRateBondResponse`` bytes into typed results."""

    if not response_bytes:
        msg = "decode_floating_bond_response: empty engine response."
        raise ValueError(msg)
    try:
        response = PriceFloatingRateBondResponse.GetRootAs(response_bytes, 0)
        actual = response.BondsLength()
    except Exception as exc:
        msg = f"decode_floating_bond_response: malformed engine response ({exc})."
        raise ValueError(msg) from exc

    if actual != expected_count:
        msg = (
            "decode_floating_bond_response: engine returned "
            f"{actual} result(s), expected {expected_count}."
        )
        raise ValueError(msg)

    results: list[FloatingBondResult] = []
    for i in range(actual):
        bond_response = response.Bonds(i)
        if bond_response is None:
            msg = f"decode_floating_bond_response: null bond result at index {i}."
            raise ValueError(msg)
        results.append(
            FloatingBondResult(
                npv=float(bond_response.Npv()),
                clean_price=float(bond_response.CleanPrice()),
                dirty_price=float(bond_response.DirtyPrice()),
                accrued=float(bond_response.AccruedAmount()),
                extras={
                    "yield": float(bond_response.Yield()),
                    "accrued_days": float(bond_response.AccruedDays()),
                    "macaulay_duration": float(bond_response.MacaulayDuration()),
                    "modified_duration": float(bond_response.ModifiedDuration()),
                    "convexity": float(bond_response.Convexity()),
                    "bps": float(bond_response.Bps()),
                },
                cashflows=decode_bond_flows(bond_response),
            )
        )
    return results


def decode_fixed_bond_request_wire(request_bytes: bytes) -> dict[str, Any]:
    """Decode the EXACT transmitted fixed-rate bond request bytes to JSON.

    Reads the buffer with the generated FlatBuffers reader
    (``PriceFixedRateBondRequestT.InitFromPackedBuf``) so the result is provably
    derived from the wire bytes, then renders it JSON-safe via the shared
    :func:`serialize_fb_object`. Best-effort: a malformed buffer degrades to a
    marker dict, never raises. Mirrors ``decode_swap_ir_request_wire``.
    """

    try:
        request = PriceFixedRateBondRequestT.InitFromPackedBuf(request_bytes, 0)
    except Exception as exc:  # tracing is best-effort — never raise
        return {"__undecodable__": True, "exc_type": type(exc).__name__}
    return serialize_fb_object(request)


def decode_floating_bond_request_wire(request_bytes: bytes) -> dict[str, Any]:
    """Decode the EXACT transmitted floating-rate bond request bytes to JSON.

    Reads the buffer with the generated FlatBuffers reader
    (``PriceFloatingRateBondRequestT.InitFromPackedBuf``) so the result is
    provably derived from the wire bytes, then renders it JSON-safe via the
    shared :func:`serialize_fb_object`. Best-effort: a malformed buffer degrades
    to a marker dict, never raises. Mirrors ``decode_swap_ir_request_wire``.
    """

    try:
        request = PriceFloatingRateBondRequestT.InitFromPackedBuf(request_bytes, 0)
    except Exception as exc:  # tracing is best-effort — never raise
        return {"__undecodable__": True, "exc_type": type(exc).__name__}
    return serialize_fb_object(request)


async def price_fixed_bond_batch(
    engine: EngineClient,
    batch: EngineBatch[FixedBondTrade],
    *,
    resolved: ResolvedMarketData,
) -> Sequence[FixedBondResult]:
    """The per-product translator injected into the ``execute`` runner.

    ``resolved`` is the route-captured :class:`ResolvedMarketData` the
    route's ``price_batch`` lambda binds; it carries the faithful discount curve
    + quotes the request is assembled from.
    """

    request_bytes = build_fixed_bond_request(batch.trades, resolved=resolved)
    response_bytes = await engine.call(FIXED_BOND_ENGINE_RPC, request_bytes)
    return decode_fixed_bond_response(response_bytes, expected_count=len(batch.trades))


async def price_floating_bond_batch(
    engine: EngineClient,
    batch: EngineBatch[FloatingBondTrade],
    *,
    resolved: ResolvedMarketData,
) -> Sequence[FloatingBondResult]:
    """The per-product translator for the floating-rate bond endpoint.

    ``resolved`` is the route-captured :class:`ResolvedMarketData`
    carrying the faithful discount + projection curves, projection index, and
    quotes the request is assembled from.
    """

    request_bytes = build_floating_bond_request(batch.trades, resolved=resolved)
    response_bytes = await engine.call(FLOATING_BOND_ENGINE_RPC, request_bytes)
    return decode_floating_bond_response(response_bytes, expected_count=len(batch.trades))


async def price_fixed_bond_bundle(
    engine: EngineClient,
    items: Sequence[BundleItem[FixedBondTrade]],
    *,
    max_trades: int | None = None,
    max_concurrency: int = DEFAULT_MAX_CONCURRENCY,
) -> list[FixedBondResult]:
    """Price fixed-rate bonds on several resolved markets, sharing engine requests.

    Each item carries its own discount curve (:class:`ResolvedMarketData`);
    compatible markets share a request
    (:mod:`~quantra_orchestrator.pricing.market_bundle`), every bond keeps its
    own discount-curve reference. Results come back in input order.
    """

    def build(
        trades: Sequence[FixedBondTrade], market: ResolvedMarketData
    ) -> tuple[EngineRpc, Any]:
        return FIXED_BOND_ENGINE_RPC, build_fixed_bond_request_object(trades, resolved=market)

    return await price_bundle(
        engine,
        items,
        build=build,
        trades_attr="bonds",
        pack=pack_request,
        decode=lambda data, count, _rpc: decode_fixed_bond_response(data, expected_count=count),
        max_trades=max_trades,
        max_concurrency=max_concurrency,
    )


async def price_floating_bond_bundle(
    engine: EngineClient,
    items: Sequence[BundleItem[FloatingBondTrade]],
    *,
    max_trades: int | None = None,
    max_concurrency: int = DEFAULT_MAX_CONCURRENCY,
) -> list[FloatingBondResult]:
    """Price floating-rate bonds on several resolved markets, sharing engine requests.

    Each item carries its own discount / projection curves and index;
    compatible markets share a request, every bond keeps its own references.
    Results come back in input order.
    """

    def build(
        trades: Sequence[FloatingBondTrade], market: ResolvedMarketData
    ) -> tuple[EngineRpc, Any]:
        return FLOATING_BOND_ENGINE_RPC, build_floating_bond_request_object(trades, resolved=market)

    return await price_bundle(
        engine,
        items,
        build=build,
        trades_attr="bonds",
        pack=pack_request,
        decode=lambda data, count, _rpc: decode_floating_bond_response(data, expected_count=count),
        max_trades=max_trades,
        max_concurrency=max_concurrency,
    )


_BOND_META_KEYS: Final[tuple[str, ...]] = (
    "pricing",
    "seed_example",
    "local_id",
    "name",
    "description",
    "index",
    "index_id",
    "discount_curve_id",
    "forecast_curve_id",
    "curve_set_id",
    "use_same_curve",
)
_SCHEDULE_KEYS: Final[tuple[str, ...]] = (
    "frequency",
    "calendar",
    "convention",
    "termination_date_convention",
    "date_generation_rule",
    "end_of_month",
)
_FIXED_BOND_KEYS: Final[tuple[str, ...]] = (
    "face_amount",
    "coupon_rate",
    "settlement_days",
    "redemption",
    "issue_date",
    "effective_date",
    "termination_date",
    "accrual_day_counter",
    "payment_convention",
    "yield",
    *_SCHEDULE_KEYS,
    *_BOND_META_KEYS,
)
_FLOATING_BOND_KEYS: Final[tuple[str, ...]] = (
    "face_amount",
    "spread",
    "fixing_days",
    "in_arrears",
    "settlement_days",
    "redemption",
    "issue_date",
    "effective_date",
    "termination_date",
    "accrual_day_counter",
    "payment_convention",
    "yield",
    *_SCHEDULE_KEYS,
    *_BOND_META_KEYS,
)


def _bond_dates(body: Mapping[str, Any], *, product: str) -> tuple[str, str, str]:
    issue_date = read_date(body, "issue_date", product=product)
    effective_date = read_date(body, "effective_date", product=product)
    termination_date = read_date(body, "termination_date", product=product)
    check_dates_ordered(
        effective_date,
        termination_date,
        product=product,
        start_field="effective_date",
        end_field="termination_date",
    )
    return issue_date, effective_date, termination_date


def _bond_amounts(body: Mapping[str, Any], *, product: str) -> tuple[float, int, float]:
    face_amount = (
        read_number(body, "face_amount", product=product, positive=True)
        if body.get("face_amount") is not None
        else _DEFAULT_FACE
    )
    settlement_days = read_int(
        body, "settlement_days", _DEFAULT_SETTLEMENT_DAYS, product=product, minimum=0
    )
    redemption = (
        read_number(body, "redemption", product=product, positive=True)
        if body.get("redemption") is not None
        else _DEFAULT_REDEMPTION
    )
    return face_amount, settlement_days, redemption


def _build_one_fixed_bond(trade: FixedBondTrade, *, discount_curve_id: str) -> PriceFixedRateBondT:
    """Map one :class:`FixedBondTrade` to a ``PriceFixedRateBond`` FB graph.

    Required: ``coupon_rate`` (decimal), the three dates (``effective_date`` <
    ``termination_date``), the coupon ``frequency``, the schedule ``calendar``
    and the ``accrual_day_counter`` (a bond's conventions depend on its
    market; none is assumed). Defaults: face 100, redemption 100, settlement
    2 days, payment / schedule conventions Unadjusted, rule Backward. The
    yield / duration block defaults to the bond's own accrual basis and
    coupon frequency (``yield`` overrides). Unknown keys are rejected.
    """

    body: Mapping[str, Any] = trade.bond or {}
    product = "bonds_fixed"
    reject_unknown_keys(body, _FIXED_BOND_KEYS, product=product)
    _require_trade_fields(body, _REQUIRED_FIXED_BOND_FIELDS, product=product)
    face_amount, settlement_days, redemption = _bond_amounts(body, product=product)
    rate = read_rate(body, "coupon_rate", None, product=product)
    issue_date, effective_date, termination_date = _bond_dates(body, product=product)
    frequency = require_enum(body, "frequency", Frequency, product=product)
    calendar = require_enum(body, "calendar", Calendar, product=product)
    accrual_day_counter = require_enum(body, "accrual_day_counter", DayCounter, product=product)

    schedule = read_schedule(
        body,
        effective_date=effective_date,
        termination_date=termination_date,
        defaults=ScheduleDefaults(
            calendar=calendar,
            frequency=frequency,
            convention=BusinessDayConvention.Unadjusted,
            termination_date_convention=BusinessDayConvention.Unadjusted,
            date_generation_rule=DateGenerationRule.Backward,
        ),
        product=product,
    )

    bond = FixedRateBondT()
    bond.settlementDays = settlement_days
    bond.faceAmount = face_amount
    bond.rate = rate
    bond.accrualDayCounter = accrual_day_counter
    bond.paymentConvention = read_enum(
        body,
        "payment_convention",
        BusinessDayConvention,
        BusinessDayConvention.Unadjusted,
        product=product,
    )
    bond.redemption = redemption
    bond.issueDate = issue_date
    bond.schedule = schedule

    price_bond = PriceFixedRateBondT()
    price_bond.fixedRateBond = bond
    price_bond.discountingCurve = discount_curve_id
    price_bond.yield_ = read_yield(
        body, product=product, day_counter=accrual_day_counter, frequency=frequency
    )
    return price_bond


def _build_one_floating_bond(
    trade: FloatingBondTrade,
    *,
    discount_curve_id: str,
    projection_curve_id: str,
    index_def: IndexDefT,
    float_frequency: int | None,
) -> PriceFloatingRateBondT:
    """Map one :class:`FloatingBondTrade` to a ``PriceFloatingRateBond`` FB graph.

    Required: ``spread`` (decimal), the three dates. From the index unless
    stated: the coupon ``frequency`` (index tenor; an overnight index has no
    tenor frequency, so the frequency is then required), the schedule
    ``calendar``, the ``accrual_day_counter`` and the ``fixing_days``.
    Defaults otherwise: face 100, redemption 100, settlement 2 days, in
    advance, ModifiedFollowing, rule Forward. The yield block defaults to the
    accrual basis and coupon frequency. Unknown keys are rejected.
    """

    body: Mapping[str, Any] = trade.bond or {}
    product = "bonds_floating"
    reject_unknown_keys(body, _FLOATING_BOND_KEYS, product=product)
    _require_trade_fields(body, _REQUIRED_FLOATING_BOND_FIELDS, product=product)
    face_amount, settlement_days, redemption = _bond_amounts(body, product=product)
    spread = read_rate(body, "spread", None, product=product)
    fixing_days = read_int(
        body, "fixing_days", int(index_def.fixingDays), product=product, minimum=0
    )
    in_arrears = read_bool(body, "in_arrears", False, product=product)
    issue_date, effective_date, termination_date = _bond_dates(body, product=product)
    default_frequency = None if index_def.indexType == IndexType.Overnight else float_frequency
    if default_frequency is None and body.get("frequency") is None:
        raise InvalidTradeFieldError(
            product=product,
            field="frequency",
            value=None,
            reason=(
                "the index has no coupon frequency of its own (overnight index or an "
                "irregular tenor); state the coupon frequency."
            ),
        )

    schedule = read_schedule(
        body,
        effective_date=effective_date,
        termination_date=termination_date,
        defaults=ScheduleDefaults(
            calendar=int(index_def.calendar),
            frequency=default_frequency if default_frequency is not None else Frequency.Annual,
            convention=BusinessDayConvention.ModifiedFollowing,
            termination_date_convention=BusinessDayConvention.ModifiedFollowing,
            date_generation_rule=DateGenerationRule.Forward,
        ),
        product=product,
    )
    accrual_day_counter = read_enum(
        body, "accrual_day_counter", DayCounter, int(index_def.dayCounter), product=product
    )

    bond = FloatingRateBondT()
    bond.settlementDays = settlement_days
    bond.faceAmount = face_amount
    bond.schedule = schedule
    bond.index = build_index_ref(str(index_def.id))
    bond.accrualDayCounter = accrual_day_counter
    bond.paymentConvention = read_enum(
        body,
        "payment_convention",
        BusinessDayConvention,
        BusinessDayConvention.ModifiedFollowing,
        product=product,
    )
    bond.fixingDays = fixing_days
    bond.spread = spread
    bond.inArrears = in_arrears
    bond.redemption = redemption
    bond.issueDate = issue_date

    price_bond = PriceFloatingRateBondT()
    price_bond.floatingRateBond = bond
    price_bond.discountingCurve = discount_curve_id
    price_bond.forwardingCurve = projection_curve_id
    price_bond.couponPricer = CANONICAL_COUPON_PRICER_ID
    price_bond.yield_ = read_yield(
        body, product=product, day_counter=accrual_day_counter, frequency=schedule.frequency
    )
    return price_bond


__all__ = [
    "FIXED_BOND_ENGINE_RPC",
    "FLOATING_BOND_ENGINE_RPC",
    "build_fixed_bond_request",
    "build_floating_bond_request",
    "decode_fixed_bond_response",
    "decode_floating_bond_response",
    "price_fixed_bond_batch",
    "price_floating_bond_batch",
]
