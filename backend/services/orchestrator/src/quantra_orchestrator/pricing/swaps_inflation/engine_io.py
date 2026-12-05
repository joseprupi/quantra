"""Engine wire-layer for the inflation-swap pricing path.

Three callables, structurally identical to the swap_ir / swaption /
bonds / cds / equity_options ``engine_io`` modules (the per-
product split):

* :func:`build_swap_inflation_request` — turn one
  :class:`EngineBatch[InflationSwapTrade]` into the FlatBuffers
  payload the engine expects on the
  :attr:`EngineRpc.PRICE_ZERO_COUPON_INFLATION_SWAP` *or*
  :attr:`EngineRpc.PRICE_YEAR_ON_YEAR_INFLATION_SWAP` RPC,
  branching on the ``swap_kind`` discriminator carried in
  ``shared_inputs``.
* :func:`decode_swap_inflation_response` — turn the engine's
  response bytes (a ``ZeroCouponInflationSwapResponse`` /
  ``YearOnYearInflationSwapResponse`` flatbuffer) into a
  ``Sequence[InflationSwapResult]`` (one per trade in the batch,
  in input order).
* :func:`price_swap_inflation_batch` — the per-product translator
  the concurrency seam's :func:`execute` runner injects via
  its ``price_batch=`` parameter.

RPC naming (settled): an earlier design referred to a single
``EngineRpc.PRICE_SWAP_INFLATION``
placeholder; the canonical enum
(:mod:`quantra_common.engine_client.rpcs`) has two RPCs — one per
swap kind. Following the precedent of
``PRICE_VANILLA_SWAP`` / ``PRICE_FIXED_RATE_BOND`` /
``PRICE_FLOATING_RATE_BOND`` / ``PRICE_EQUITY_OPTION``, this
module honors the enum and branches on ``swap_kind`` rather than
introducing a new wrapper RPC. The ``shared_inputs`` carries the
discriminator so :func:`execute` doesn't need a
per-RPC seam.

Trade-body keys honored (matching the engine's
``test_price_zero_coupon_inflation_swap_smoke`` / YYIIS reference
fixtures):

* Top-level ``zero_coupon_inflation_swap`` / ``year_on_year_inflation_swap``
  block; engine-canonical nested shape preferred but loose
  top-level keys also accepted as a forward-compat fallback.
* ``swap_type`` (``"Payer"`` / ``"Receiver"``, default Payer).
* ``notional`` (float, default 1,000,000).
* ZCIIS: ``start_date`` / ``maturity_date`` (default 5Y window
  starting at the canonical as-of date), ``fixed_rate``,
  ``fixed_calendar``, ``fixed_convention``, ``day_counter``,
  ``observation_lag``, ``observation_interpolation``,
  ``adjust_observation_dates``, ``inflation_calendar``,
  ``inflation_convention``, ``inflation_index_id``.
* YYIIS: ``fixed_schedule`` / ``yoy_schedule``
  (``effective_date`` / ``termination_date`` / ``frequency`` /
  ``calendar`` / ``convention`` /
  ``termination_date_convention`` / ``date_generation_rule``),
  ``fixed_rate``, ``fixed_day_counter``, ``yoy_day_counter``,
  ``observation_lag``, ``observation_interpolation``, ``spread``,
  ``payment_calendar``, ``payment_convention``,
  ``inflation_index_id``.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Final

import flatbuffers

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import (
    BusinessDayConvention,
)
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.CPIInterpolationType import (
    CPIInterpolationType,
)
from quantra_common.engine_client._generated.quantra.enums.DateGenerationRule import (
    DateGenerationRule,
)
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.enums.SwapType import SwapType
from quantra_common.engine_client._generated.quantra.enums.TimeUnit import TimeUnit
from quantra_common.engine_client._generated.quantra.Period import PeriodT
from quantra_common.engine_client._generated.quantra.PriceYearOnYearInflationSwap import (
    PriceYearOnYearInflationSwapT,
)
from quantra_common.engine_client._generated.quantra.PriceYearOnYearInflationSwapRequest import (
    PriceYearOnYearInflationSwapRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceYearOnYearInflationSwapResponse import (
    PriceYearOnYearInflationSwapResponse,
)
from quantra_common.engine_client._generated.quantra.PriceZeroCouponInflationSwap import (
    PriceZeroCouponInflationSwapT,
)
from quantra_common.engine_client._generated.quantra.PriceZeroCouponInflationSwapRequest import (
    PriceZeroCouponInflationSwapRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceZeroCouponInflationSwapResponse import (
    PriceZeroCouponInflationSwapResponse,
)
from quantra_common.engine_client._generated.quantra.Schedule import ScheduleT
from quantra_common.engine_client._generated.quantra.YearOnYearInflationSwap import (
    YearOnYearInflationSwapT,
)
from quantra_common.engine_client._generated.quantra.ZeroCouponInflationSwap import (
    ZeroCouponInflationSwapT,
)
from quantra_orchestrator.pricing._readers import PeriodError, parse_period
from quantra_orchestrator.pricing._trade_fields import (
    InvalidTradeFieldError,
    ScheduleDefaults,
    check_dates_ordered,
    read_bool,
    read_date,
    read_enum,
    read_number,
    read_object,
    read_rate,
    read_schedule,
    reject_unknown_keys,
)
from quantra_orchestrator.pricing._translator import (
    CurveRole,
    InflationIndexTranslationError,
    QuoteResolutionError,
    ResolvedMarketData,
    TranslationError,
    build_pricing_from_resolved,
    inflation_trade_index_id,
    resolved_curve_id,
)
from quantra_orchestrator.pricing.concurrency import EngineBatch
from quantra_orchestrator.pricing.errors import map_generic_translation_error
from quantra_orchestrator.pricing.swap_ir.engine_io import _decode_leg_flows
from quantra_orchestrator.pricing.swaps_inflation.errors import (
    SwapInflationCurveResolutionFailedError,
    SwapInflationIndexResolutionFailedError,
    SwapInflationMissingTradeFieldsError,
    SwapInflationQuoteResolutionFailedError,
)
from quantra_orchestrator.pricing.swaps_inflation.models import (
    InflationSwapResult,
    InflationSwapTrade,
)
from quantra_orchestrator.tracing.stages import serialize_fb_object

SWAP_INFLATION_ZERO_COUPON_RPC: Final[EngineRpc] = EngineRpc.PRICE_ZERO_COUPON_INFLATION_SWAP
"""Engine RPC for zero-coupon inflation-indexed swaps (ZCIIS)."""

SWAP_INFLATION_YEAR_ON_YEAR_RPC: Final[EngineRpc] = EngineRpc.PRICE_YEAR_ON_YEAR_INFLATION_SWAP
"""Engine RPC for year-on-year inflation-indexed swaps (YYIIS)."""

_DEFAULT_YYIIS_SPREAD: Final[float] = 0.0

# Economic fields with NO sensible market-convention default. Historically a
# missing key here silently priced a fixture inflation swap (1M notional,
# fixture fixed rates, hardcoded 2025→2030/2027 dates). Now a hard 422
# ``swap_inflation_missing_trade_fields`` per field; YYIIS schedule dates
# are reported with a ``fixed_schedule.`` / ``yoy_schedule.`` prefix.
_REQUIRED_ZCIIS_FIELDS: Final[tuple[str, ...]] = (
    "notional",
    "fixed_rate",
    "start_date",
    "maturity_date",
)
_REQUIRED_YYIIS_FIELDS: Final[tuple[str, ...]] = (
    "notional",
    "fixed_rate",
)
_REQUIRED_YYIIS_SCHEDULE_FIELDS: Final[tuple[str, ...]] = (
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
        raise SwapInflationMissingTradeFieldsError(product=product, missing_fields=missing)


def _require_yyiis_trade_fields(body: Mapping[str, Any]) -> None:
    """YYIIS variant: dates live in the two nested schedule blocks."""

    missing = [field for field in _REQUIRED_YYIIS_FIELDS if body.get(field) in (None, "")]
    for block in ("fixed_schedule", "yoy_schedule"):
        raw = body.get(block)
        schedule: Mapping[str, Any] = raw if isinstance(raw, Mapping) else {}
        missing.extend(
            f"{block}.{field}"
            for field in _REQUIRED_YYIIS_SCHEDULE_FIELDS
            if schedule.get(field) in (None, "")
        )
    if missing:
        raise SwapInflationMissingTradeFieldsError(
            product="swaps_inflation", missing_fields=missing
        )


_SWAP_KIND_ZERO_COUPON: Final[str] = "zero_coupon"
_SWAP_KIND_YEAR_ON_YEAR: Final[str] = "year_on_year"

_PRODUCT: Final[str] = "swaps_inflation"


def _read_inflation_swap_type(body: Mapping[str, Any], *, kind: str) -> int:
    """``swap_type`` (REQUIRED): ``Payer`` pays the FIXED leg, on both swap kinds.

    The engine's two inflation swaps read the flag differently: a year-on-year
    ``Payer`` pays the fixed leg, a zero-coupon ``Payer`` pays the inflation
    leg. The ``/v1`` contract is one meaning (Payer pays fixed, as on every
    rate product), so the zero-coupon flag is inverted on the wire.
    """

    value = body.get("swap_type")
    if not isinstance(value, str) or value.lower() not in ("payer", "receiver"):
        raise InvalidTradeFieldError(
            product=_PRODUCT,
            field="swap_type",
            value=value,
            reason="required; Payer (pays the fixed leg) or Receiver.",
            allowed=["Payer", "Receiver"],
        )
    pays_fixed = value.lower() == "payer"
    if kind == _SWAP_KIND_ZERO_COUPON:
        return int(SwapType.Receiver if pays_fixed else SwapType.Payer)
    return int(SwapType.Payer if pays_fixed else SwapType.Receiver)


def _read_period(
    body: Mapping[str, Any], key: str, *, default_n: int, default_unit: int
) -> PeriodT:
    """Read a lag: ``"3M"`` or ``{n, unit}``; absent → the default; anything else → 422."""

    raw = body.get(key)
    period = PeriodT()
    if raw is None:
        period.n = default_n
        period.unit = default_unit
        return period
    try:
        n, unit = parse_period(raw)
    except PeriodError as exc:
        raise InvalidTradeFieldError(
            product=_PRODUCT, field=key, value=raw, reason=f"{exc}."
        ) from None
    period.n = n
    period.unit = unit
    return period


def build_swap_inflation_request(
    trades: Sequence[InflationSwapTrade],
    shared_inputs: Mapping[str, Any],
    *,
    resolved: ResolvedMarketData,
) -> bytes:
    """Encode one batch of inflation-swap trades into FlatBuffers bytes.

    Branches on ``shared_inputs["swap_kind"]`` to pick between
    :class:`PriceZeroCouponInflationSwapRequestT` (ZCIIS) and
    :class:`PriceYearOnYearInflationSwapRequestT` (YYIIS).

    The ``Pricing`` context is a *faithful* encoding of the caller's
    resolved nominal + inflation curves and inflation index, built
    once per batch by
    :func:`~quantra_orchestrator.pricing._translator.build_pricing_from_resolved`
    — the nominal discount curve under ``rates.curves`` with the
    resolved quote values substituted in, the inflation curve
    + index under ``Pricing.inflation`` (the index body verbatim per
    the no-MD-fallback rule, the inflation-curve helpers quote-substituted), never the
    canonical EU-HICP fixture. The ``swap_kind`` discriminator stays
    in ``shared_inputs`` and is threaded in as the
    ``inflation_swap_kind`` argument; ``resolved`` reaches here by
    route-closure capture, not through the seam. Required economic
    fields (notional, rates, dates) must be present on each trade
    (422 ``swap_inflation_missing_trade_fields`` otherwise), and the
    per-trade discount / inflation curve + inflation index references
    honour the resolved entity ids. Neutral translator
    failures map onto the swaps_inflation 422 codes
    (``swap_inflation_quote_resolution_failed`` /
    ``swap_inflation_index_resolution_failed`` /
    ``swap_inflation_curve_resolution_failed``) so the catalog is
    unchanged.
    """

    request = build_swap_inflation_request_object(trades, shared_inputs, resolved=resolved)
    builder = flatbuffers.Builder(2048)
    # ForceDefaults: the engine requires every set field explicit on the wire;
    # zero-default enums/scalars (e.g. Frequency.Annual == 0) must not be omitted.
    builder.ForceDefaults(True)
    builder.Finish(request.Pack(builder))
    return bytes(builder.Output())


def swap_inflation_engine_rpc(shared_inputs: Mapping[str, Any]) -> EngineRpc:
    """The RPC of a batch: YYIIS or ZCIIS by ``shared_inputs["swap_kind"]``."""

    if _resolve_swap_kind(shared_inputs) == _SWAP_KIND_YEAR_ON_YEAR:
        return SWAP_INFLATION_YEAR_ON_YEAR_RPC
    return SWAP_INFLATION_ZERO_COUPON_RPC


def build_swap_inflation_request_object(
    trades: Sequence[InflationSwapTrade],
    shared_inputs: Mapping[str, Any],
    *,
    resolved: ResolvedMarketData,
) -> PriceYearOnYearInflationSwapRequestT | PriceZeroCouponInflationSwapRequestT:
    """The object-API request :func:`build_swap_inflation_request` packs (see there)."""

    swap_kind = _resolve_swap_kind(shared_inputs)
    try:
        pricing = build_pricing_from_resolved(resolved, inflation_swap_kind=swap_kind)
    except QuoteResolutionError as exc:
        raise SwapInflationQuoteResolutionFailedError(
            missing_canonical_ids=exc.missing_canonical_ids,
            as_of=resolved.as_of,
        ) from exc
    except TranslationError as exc:
        generic = map_generic_translation_error(exc, product=_PRODUCT)
        if generic is not None:
            raise generic from exc
        reason = str(getattr(exc, "reason", exc))
        details = getattr(exc, "details", None)
        if isinstance(exc, InflationIndexTranslationError):
            raise SwapInflationIndexResolutionFailedError(reason=reason, details=details) from exc
        raise SwapInflationCurveResolutionFailedError(reason=reason, details=details) from exc

    discount_curve_id = _resolve_nominal_curve_ref(resolved)
    inflation_curve_id = _resolve_inflation_curve_ref(resolved)
    inflation_index_id = _resolve_inflation_index_ref(resolved, swap_kind=swap_kind)

    if swap_kind == _SWAP_KIND_YEAR_ON_YEAR:
        request = PriceYearOnYearInflationSwapRequestT()
        request.pricing = pricing
        request.swaps = [
            _build_one_yyiis(
                trade,
                discount_curve_id=discount_curve_id,
                inflation_curve_id=inflation_curve_id,
                inflation_index_id=inflation_index_id,
            )
            for trade in trades
        ]
        request.includeFlows = bool(shared_inputs.get("include_flows"))
        return request
    request_zc = PriceZeroCouponInflationSwapRequestT()
    request_zc.pricing = pricing
    request_zc.swaps = [
        _build_one_zciis(
            trade,
            discount_curve_id=discount_curve_id,
            inflation_curve_id=inflation_curve_id,
            inflation_index_id=inflation_index_id,
        )
        for trade in trades
    ]
    request_zc.includeFlows = bool(shared_inputs.get("include_flows"))
    return request_zc


def _resolve_nominal_curve_ref(resolved: ResolvedMarketData) -> str:
    """Return the resolved nominal discount curve id by role.

    Reads the nominal reference id off the role map; falls back to the first
    translated curve so a role-less caller stays robust.
    ``build_pricing_from_resolved`` has already rejected the empty-curve case, so
    ``curves[0]`` is safe. Never ``CANONICAL_DISCOUNT_CURVE_ID``.
    """

    return resolved.curve_id_for_role(CurveRole.NOMINAL) or resolved_curve_id(resolved.curves[0])


def _resolve_inflation_curve_ref(resolved: ResolvedMarketData) -> str:
    """Return the resolved inflation curve id the per-trade ``inflationCurve`` ref points at.

    The inflation route always supplies exactly one resolved inflation curve, so
    the reference honours that resolved entity id, never
    ``CANONICAL_INFLATION_CURVE_ID``. An absent curve is defensively surfaced as
    the swaps_inflation curve-resolution 422.
    """

    if resolved.inflation_curve is None:
        raise SwapInflationCurveResolutionFailedError(
            reason=("No resolved inflation curve to reference in the inflation-swap request."),
            details=[{"role": "inflation", "resolved_inflation_curve": None}],
        )
    return resolved_curve_id(resolved.inflation_curve)


def _resolve_inflation_index_ref(resolved: ResolvedMarketData, *, swap_kind: str) -> str:
    """Return the resolved inflation index id the per-trade ``inflationIndexId`` ref points at.

    The inflation route always supplies exactly one resolved inflation index, so
    the reference honours its resolved ``index_id``, never
    ``CANONICAL_INFLATION_INDEX_ID``. An absent index is defensively surfaced as
    the swaps_inflation index-resolution 422.
    """

    if resolved.inflation_index is None:
        raise SwapInflationIndexResolutionFailedError(
            reason=("No resolved inflation index to reference in the inflation-swap request."),
            details=[{"resolved_inflation_index": None}],
        )
    return inflation_trade_index_id(resolved.inflation_index, swap_kind=swap_kind)


def decode_swap_inflation_response(
    response_bytes: bytes,
    *,
    expected_count: int,
    swap_kind: str,
) -> list[InflationSwapResult]:
    """Decode the engine's inflation-swap response into typed results.

    Branches on ``swap_kind`` to pick between
    :class:`ZeroCouponInflationSwapResponse` (per-trade ``npv``,
    ``fair_rate``, ``fixed_leg_*`` / ``inflation_leg_npv``) and
    :class:`YearOnYearInflationSwapResponse` (adds ``fair_spread``,
    ``yoy_leg_*`` instead of ``inflation_leg_*``).
    """

    if not response_bytes:
        msg = "decode_swap_inflation_response: empty engine response."
        raise ValueError(msg)

    if swap_kind == _SWAP_KIND_YEAR_ON_YEAR:
        return _decode_yyiis(response_bytes, expected_count=expected_count)
    return _decode_zciis(response_bytes, expected_count=expected_count)


def decode_swap_inflation_request_wire(
    request_bytes: bytes, *, rpc: str | None = None
) -> dict[str, Any]:
    """Decode the EXACT transmitted inflation-swap request bytes to JSON.

    Inflation swaps ride two distinct request roots — ZCIIS
    (:class:`PriceZeroCouponInflationSwapRequestT`) and YYIIS
    (:class:`PriceYearOnYearInflationSwapRequestT`) — so the reader is picked
    from the captured RPC (``rpc``): the YYIIS reader only when the wire RPC is
    :attr:`SWAP_INFLATION_YEAR_ON_YEAR_RPC`, otherwise the ZCIIS reader (the
    default one-variant case). Renders the unpacked object JSON-safe via the
    shared :func:`serialize_fb_object`. Best-effort: a malformed buffer degrades
    to a marker dict, never raises. Mirrors ``decode_swap_ir_request_wire``.
    """

    reader = (
        PriceYearOnYearInflationSwapRequestT
        if rpc == SWAP_INFLATION_YEAR_ON_YEAR_RPC.value
        else PriceZeroCouponInflationSwapRequestT
    )
    try:
        request = reader.InitFromPackedBuf(request_bytes, 0)
    except Exception as exc:  # tracing is best-effort — never raise
        return {"__undecodable__": True, "exc_type": type(exc).__name__}
    return serialize_fb_object(request)


async def price_swap_inflation_batch(
    engine: EngineClient,
    batch: EngineBatch[InflationSwapTrade],
    *,
    resolved: ResolvedMarketData,
) -> Sequence[InflationSwapResult]:
    """The per-product translator injected into the ``execute`` runner.

    One ``EngineClient.call`` per batch, dispatched to the
    :data:`SWAP_INFLATION_ZERO_COUPON_RPC` or
    :data:`SWAP_INFLATION_YEAR_ON_YEAR_RPC` RPC name based on the
    ``swap_kind`` discriminator threaded through ``shared_inputs``
    (the canonical enum has one RPC per swap kind, same
    precedent). ``resolved`` is the route-captured
    :class:`ResolvedMarketData` the route's ``price_batch``
    lambda binds; it carries the faithful nominal + inflation curves,
    quotes and inflation index the request is assembled from.
    """

    swap_kind = _resolve_swap_kind(batch.shared_inputs)
    rpc = (
        SWAP_INFLATION_YEAR_ON_YEAR_RPC
        if swap_kind == _SWAP_KIND_YEAR_ON_YEAR
        else SWAP_INFLATION_ZERO_COUPON_RPC
    )

    request_bytes = build_swap_inflation_request(
        batch.trades, batch.shared_inputs, resolved=resolved
    )
    response_bytes = await engine.call(rpc, request_bytes)
    return decode_swap_inflation_response(
        response_bytes,
        expected_count=len(batch.trades),
        swap_kind=swap_kind,
    )


# ---------------------------------------------------------------------------
# Discriminator helpers
# ---------------------------------------------------------------------------


def _resolve_swap_kind(shared_inputs: Mapping[str, Any]) -> str:
    raw = shared_inputs.get("swap_kind")
    if isinstance(raw, str) and raw == _SWAP_KIND_YEAR_ON_YEAR:
        return _SWAP_KIND_YEAR_ON_YEAR
    return _SWAP_KIND_ZERO_COUPON


def _swap_body(trade: InflationSwapTrade, *, kind: str) -> Mapping[str, Any]:
    """Return the engine-canonical inflation-swap inner block.

    Accepts both the engine-canonical nested shape
    (``{"zero_coupon_inflation_swap": {...}}``) and a loose
    top-level shape (the body itself carries the swap fields).
    """

    body_root: Mapping[str, Any] = trade.swap or {}
    nested_key = (
        "year_on_year_inflation_swap"
        if kind == _SWAP_KIND_YEAR_ON_YEAR
        else "zero_coupon_inflation_swap"
    )

    swaps_list = body_root.get("swaps")
    if isinstance(swaps_list, list):
        for entry in swaps_list:
            if isinstance(entry, Mapping):
                inner = entry.get(nested_key)
                if isinstance(inner, Mapping):
                    return inner
                if kind == _SWAP_KIND_ZERO_COUPON and "zero_coupon_inflation_swap" in entry:
                    candidate = entry["zero_coupon_inflation_swap"]
                    if isinstance(candidate, Mapping):
                        return candidate
                if kind == _SWAP_KIND_YEAR_ON_YEAR and "year_on_year_inflation_swap" in entry:
                    candidate = entry["year_on_year_inflation_swap"]
                    if isinstance(candidate, Mapping):
                        return candidate

    nested = body_root.get(nested_key)
    if isinstance(nested, Mapping):
        return nested
    return body_root


# ---------------------------------------------------------------------------
# ZCIIS builder + decoder
# ---------------------------------------------------------------------------


def _build_one_zciis(
    trade: InflationSwapTrade,
    *,
    discount_curve_id: str,
    inflation_curve_id: str,
    inflation_index_id: str,
) -> PriceZeroCouponInflationSwapT:
    """Map one :class:`InflationSwapTrade` to a ``PriceZeroCouponInflationSwap``.

    The ``discountingCurve`` / ``inflationCurve`` / ``inflationIndexId``
    references honour the resolved entity ids the translator placed in the
    ``Pricing`` graph, never ``CANONICAL_*``.
    """

    body = _swap_body(trade, kind=_SWAP_KIND_ZERO_COUPON)
    reject_unknown_keys(body, _ZCIIS_KEYS, product=_PRODUCT)
    _require_trade_fields(body, _REQUIRED_ZCIIS_FIELDS, product=_PRODUCT)
    _check_trade_index(body, inflation_index_id)
    start_date = read_date(body, "start_date", product=_PRODUCT)
    maturity_date = read_date(body, "maturity_date", product=_PRODUCT)
    check_dates_ordered(
        start_date,
        maturity_date,
        product=_PRODUCT,
        start_field="start_date",
        end_field="maturity_date",
    )

    swap = ZeroCouponInflationSwapT()
    swap.swapType = _read_inflation_swap_type(body, kind=_SWAP_KIND_ZERO_COUPON)
    swap.notional = read_number(body, "notional", product=_PRODUCT, positive=True)
    swap.startDate = start_date
    swap.maturityDate = maturity_date
    swap.fixedCalendar = read_enum(
        body, "fixed_calendar", Calendar, Calendar.TARGET, product=_PRODUCT
    )
    swap.fixedConvention = read_enum(
        body,
        "fixed_convention",
        BusinessDayConvention,
        BusinessDayConvention.ModifiedFollowing,
        product=_PRODUCT,
    )
    swap.dayCounter = read_enum(
        body, "day_counter", DayCounter, DayCounter.Actual365Fixed, product=_PRODUCT
    )
    swap.fixedRate = read_rate(body, "fixed_rate", None, product=_PRODUCT)
    swap.inflationIndexId = inflation_index_id
    swap.observationLag = _read_period(
        body, "observation_lag", default_n=3, default_unit=TimeUnit.Months
    )
    swap.observationInterpolation = read_enum(
        body,
        "observation_interpolation",
        CPIInterpolationType,
        CPIInterpolationType.Linear,
        product=_PRODUCT,
    )
    swap.adjustObservationDates = read_bool(
        body, "adjust_observation_dates", False, product=_PRODUCT
    )
    swap.inflationCalendar = read_enum(
        body, "inflation_calendar", Calendar, Calendar.NullCalendar, product=_PRODUCT
    )
    swap.inflationConvention = read_enum(
        body,
        "inflation_convention",
        BusinessDayConvention,
        BusinessDayConvention.Following,
        product=_PRODUCT,
    )

    price = PriceZeroCouponInflationSwapT()
    price.zeroCouponInflationSwap = swap
    price.discountingCurve = discount_curve_id
    price.inflationCurve = inflation_curve_id
    return price


def _decode_zciis(response_bytes: bytes, *, expected_count: int) -> list[InflationSwapResult]:
    try:
        response = PriceZeroCouponInflationSwapResponse.GetRootAs(response_bytes, 0)
        actual = response.SwapsLength()
    except Exception as exc:
        msg = f"decode_swap_inflation_response: malformed ZCIIS engine response ({exc})."
        raise ValueError(msg) from exc

    if actual != expected_count:
        msg = (
            "decode_swap_inflation_response: engine returned "
            f"{actual} ZCIIS result(s), expected {expected_count}."
        )
        raise ValueError(msg)

    results: list[InflationSwapResult] = []
    for i in range(actual):
        swap_response = response.Swaps(i)
        if swap_response is None:
            msg = f"decode_swap_inflation_response: null ZCIIS swap result at index {i}."
            raise ValueError(msg)
        npv = float(swap_response.Npv())
        fair_rate = float(swap_response.FairRate())
        fixed_leg_npv = float(swap_response.FixedLegNpv())
        inflation_leg_npv = float(swap_response.InflationLegNpv())
        fixed_leg_bps = float(swap_response.FixedLegBps())
        results.append(
            InflationSwapResult(
                fixed_leg_flows=_decode_leg_flows(
                    swap_response.FixedLegFlowsLength, swap_response.FixedLegFlows
                ),
                inflation_leg_flows=_decode_leg_flows(
                    swap_response.InflationLegFlowsLength, swap_response.InflationLegFlows
                ),
                npv=npv,
                fair_rate=fair_rate,
                fair_spread=None,
                fixed_leg_bps=fixed_leg_bps,
                fixed_leg_npv=fixed_leg_npv,
                inflation_leg_npv=inflation_leg_npv,
                yoy_leg_bps=None,
                yoy_leg_npv=None,
                swap_kind=_SWAP_KIND_ZERO_COUPON,
                extras={
                    "npv": npv,
                    "fair_rate": fair_rate,
                    "fixed_leg_bps": fixed_leg_bps,
                    "fixed_leg_npv": fixed_leg_npv,
                    "inflation_leg_npv": inflation_leg_npv,
                },
            )
        )
    return results


# ---------------------------------------------------------------------------
# YYIIS builder + decoder
# ---------------------------------------------------------------------------


def _build_one_yyiis(
    trade: InflationSwapTrade,
    *,
    discount_curve_id: str,
    inflation_curve_id: str,
    inflation_index_id: str,
) -> PriceYearOnYearInflationSwapT:
    """Map one :class:`InflationSwapTrade` to a ``PriceYearOnYearInflationSwap``.

    The ``discountingCurve`` / ``inflationCurve`` / ``inflationIndexId``
    references honour the resolved entity ids the translator placed in the
    ``Pricing`` graph, never ``CANONICAL_*``.
    """

    body = _swap_body(trade, kind=_SWAP_KIND_YEAR_ON_YEAR)
    reject_unknown_keys(body, _YYIIS_KEYS, product=_PRODUCT)
    _require_yyiis_trade_fields(body)
    _check_trade_index(body, inflation_index_id)

    swap = YearOnYearInflationSwapT()
    swap.swapType = _read_inflation_swap_type(body, kind=_SWAP_KIND_YEAR_ON_YEAR)
    swap.notional = read_number(body, "notional", product=_PRODUCT, positive=True)
    swap.fixedSchedule = _build_yyiis_schedule(body, "fixed_schedule")
    swap.fixedRate = read_rate(body, "fixed_rate", None, product=_PRODUCT)
    swap.fixedDayCounter = read_enum(
        body, "fixed_day_counter", DayCounter, DayCounter.Actual365Fixed, product=_PRODUCT
    )
    swap.yoySchedule = _build_yyiis_schedule(body, "yoy_schedule")
    swap.inflationIndexId = inflation_index_id
    swap.observationLag = _read_period(
        body, "observation_lag", default_n=3, default_unit=TimeUnit.Months
    )
    swap.observationInterpolation = read_enum(
        body,
        "observation_interpolation",
        CPIInterpolationType,
        CPIInterpolationType.Linear,
        product=_PRODUCT,
    )
    swap.spread = read_rate(body, "spread", _DEFAULT_YYIIS_SPREAD, product=_PRODUCT)
    swap.yoyDayCounter = read_enum(
        body, "yoy_day_counter", DayCounter, DayCounter.Actual365Fixed, product=_PRODUCT
    )
    swap.paymentCalendar = read_enum(
        body, "payment_calendar", Calendar, Calendar.TARGET, product=_PRODUCT
    )
    swap.paymentConvention = read_enum(
        body,
        "payment_convention",
        BusinessDayConvention,
        BusinessDayConvention.ModifiedFollowing,
        product=_PRODUCT,
    )

    price = PriceYearOnYearInflationSwapT()
    price.yearOnYearInflationSwap = swap
    price.discountingCurve = discount_curve_id
    price.inflationCurve = inflation_curve_id
    return price


def _decode_yyiis(response_bytes: bytes, *, expected_count: int) -> list[InflationSwapResult]:
    try:
        response = PriceYearOnYearInflationSwapResponse.GetRootAs(response_bytes, 0)
        actual = response.SwapsLength()
    except Exception as exc:
        msg = f"decode_swap_inflation_response: malformed YYIIS engine response ({exc})."
        raise ValueError(msg) from exc

    if actual != expected_count:
        msg = (
            "decode_swap_inflation_response: engine returned "
            f"{actual} YYIIS result(s), expected {expected_count}."
        )
        raise ValueError(msg)

    results: list[InflationSwapResult] = []
    for i in range(actual):
        swap_response = response.Swaps(i)
        if swap_response is None:
            msg = f"decode_swap_inflation_response: null YYIIS swap result at index {i}."
            raise ValueError(msg)
        npv = float(swap_response.Npv())
        fair_rate = float(swap_response.FairRate())
        fair_spread = float(swap_response.FairSpread())
        fixed_leg_bps = float(swap_response.FixedLegBps())
        yoy_leg_bps = float(swap_response.YoyLegBps())
        fixed_leg_npv = float(swap_response.FixedLegNpv())
        yoy_leg_npv = float(swap_response.YoyLegNpv())
        results.append(
            InflationSwapResult(
                fixed_leg_flows=_decode_leg_flows(
                    swap_response.FixedLegFlowsLength, swap_response.FixedLegFlows
                ),
                yoy_leg_flows=_decode_leg_flows(
                    swap_response.YoyLegFlowsLength, swap_response.YoyLegFlows
                ),
                npv=npv,
                fair_rate=fair_rate,
                fair_spread=fair_spread,
                fixed_leg_bps=fixed_leg_bps,
                fixed_leg_npv=fixed_leg_npv,
                inflation_leg_npv=None,
                yoy_leg_bps=yoy_leg_bps,
                yoy_leg_npv=yoy_leg_npv,
                swap_kind=_SWAP_KIND_YEAR_ON_YEAR,
                extras={
                    "npv": npv,
                    "fair_rate": fair_rate,
                    "fair_spread": fair_spread,
                    "fixed_leg_bps": fixed_leg_bps,
                    "fixed_leg_npv": fixed_leg_npv,
                    "yoy_leg_bps": yoy_leg_bps,
                    "yoy_leg_npv": yoy_leg_npv,
                },
            )
        )
    return results


# ---------------------------------------------------------------------------
# Schedule helper and accepted keys
# ---------------------------------------------------------------------------

_META_KEYS: Final[tuple[str, ...]] = (
    "pricing",
    "seed_example",
    "local_id",
    "name",
    "description",
    "inflation_index_id",
    "swaps",
    "swap_kind",
    "zero_coupon_inflation_swap",
    "year_on_year_inflation_swap",
)
_ZCIIS_KEYS: Final[tuple[str, ...]] = (
    "swap_type",
    "notional",
    "start_date",
    "maturity_date",
    "fixed_rate",
    "fixed_calendar",
    "fixed_convention",
    "day_counter",
    "observation_lag",
    "observation_interpolation",
    "adjust_observation_dates",
    "inflation_calendar",
    "inflation_convention",
    *_META_KEYS,
)
_YYIIS_KEYS: Final[tuple[str, ...]] = (
    "swap_type",
    "notional",
    "fixed_schedule",
    "fixed_rate",
    "fixed_day_counter",
    "yoy_schedule",
    "observation_lag",
    "observation_interpolation",
    "spread",
    "yoy_day_counter",
    "payment_calendar",
    "payment_convention",
    *_META_KEYS,
)
_YYIIS_SCHEDULE_DEFAULTS: Final[ScheduleDefaults] = ScheduleDefaults(
    calendar=Calendar.TARGET,
    frequency=Frequency.Annual,
    convention=BusinessDayConvention.ModifiedFollowing,
    termination_date_convention=BusinessDayConvention.ModifiedFollowing,
    date_generation_rule=DateGenerationRule.Forward,
)
_SCHEDULE_KEYS: Final[tuple[str, ...]] = (
    "effective_date",
    "termination_date",
    "calendar",
    "frequency",
    "convention",
    "termination_date_convention",
    "date_generation_rule",
    "end_of_month",
)


def _check_trade_index(body: Mapping[str, Any], inflation_index_id: str) -> None:
    """A trade-level ``inflation_index_id`` must name the index the request resolved."""

    stated = body.get("inflation_index_id")
    if stated is None:
        return
    base_id = inflation_index_id.removesuffix("_YOY")
    if stated not in (inflation_index_id, base_id):
        raise InvalidTradeFieldError(
            product=_PRODUCT,
            field="inflation_index_id",
            value=stated,
            reason=f"the request prices on inflation index {base_id!r}; they must agree.",
        )


def _build_yyiis_schedule(body: Mapping[str, Any], key: str) -> ScheduleT:
    """One YoY leg schedule; conventions strict, dates required (checked earlier)."""

    raw = read_object(body, key, product=_PRODUCT)
    path = f"{key}."
    reject_unknown_keys(raw, _SCHEDULE_KEYS, product=_PRODUCT, path=path)
    effective = read_date(raw, "effective_date", product=_PRODUCT, path=path)
    termination = read_date(raw, "termination_date", product=_PRODUCT, path=path)
    check_dates_ordered(
        effective,
        termination,
        product=_PRODUCT,
        start_field=f"{path}effective_date",
        end_field=f"{path}termination_date",
    )
    return read_schedule(
        raw,
        effective_date=effective,
        termination_date=termination,
        defaults=_YYIIS_SCHEDULE_DEFAULTS,
        product=_PRODUCT,
        path=path,
    )


__all__ = [
    "SWAP_INFLATION_YEAR_ON_YEAR_RPC",
    "SWAP_INFLATION_ZERO_COUPON_RPC",
    "build_swap_inflation_request",
    "build_swap_inflation_request_object",
    "decode_swap_inflation_response",
    "price_swap_inflation_batch",
    "swap_inflation_engine_rpc",
]
