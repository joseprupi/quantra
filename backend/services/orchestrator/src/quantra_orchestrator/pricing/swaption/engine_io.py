"""Engine wire-layer for the swaption pricing path.

Three callables, structurally identical to the swap_ir-side
``engine_io`` (the per-product split):

* :func:`build_swaption_request` — turn one
  :class:`EngineBatch[SwaptionTrade]` into the FlatBuffers payload
  the engine expects on the ``PriceSwaption`` RPC
  (``EngineRpc.PRICE_SWAPTION``).
* :func:`decode_swaption_response` — turn the engine's response
  bytes (a ``PriceSwaptionResponse`` flatbuffer root) into a
  ``Sequence[SwaptionResult]`` (one per trade in the batch, in
  input order).
* :func:`price_swaption_batch` — the per-product translator the
  concurrency seam's :func:`execute` runner injects via its
  ``price_batch=`` parameter. Composes the two callables above
  around a single :class:`EngineClient.call`.

The ``Pricing`` context is a faithful encoding of the caller's resolved
curves, index, vol surface and model. The underlying swap is read exactly
like ``/v1/price/swap/ir`` reads a swap
(:func:`~quantra_orchestrator.pricing.swap_ir.engine_io.build_underlying_swap`):
``notional``, ``strike`` (the fixed rate), ``swap_type`` (Payer pays fixed),
``effective_date``, ``termination_date`` and the optional ``fixed_leg`` /
``floating_leg`` objects. The fixed leg must state ``day_counter`` and
``schedule.frequency`` unless the index has a market-standard swap
convention (Euribor 3M / 6M: annual 30/360 on TARGET). Swaption keys:

* ``exercise_type`` (``European`` / ``Bermudan`` / ``American``, default
  ``European``). Bermudan / American price only on a ``HullWhiteLattice``
  model (the engine rejects them on Black / Bachelier: typed 422).
* ``exercise_date`` (YYYY-MM-DD, **required** for European / American; the
  last exercise date of an American).
* ``exercise_dates`` (list of YYYY-MM-DD, **required** for Bermudan, >= 2
  dates, strictly increasing; rejected on other styles).
* ``settlement_type`` (``Physical`` / ``Cash``, default ``Physical``).
* ``settlement_method`` (``PhysicalOTC`` / ``PhysicalCleared`` for Physical,
  default ``PhysicalOTC``; ``CollateralizedCashPrice`` / ``ParYieldCurve``
  for Cash, **required** for Cash).
* ``effective_date`` / ``termination_date`` — underlying swap
  schedule (**required**).

An unknown enum name, a wrong JSON type or an inconsistent combination is the
422 ``invalid_trade_field``, as is an unknown key. The underlying float index
comes from the request, the saved swaption, or the forwarding curve (see
:mod:`quantra_orchestrator.pricing._index_resolution`).

The RPC name is :attr:`EngineRpc.PRICE_SWAPTION` — the canonical
entry in the engine's ``rpc_service QuantraServer`` block. Pinned
in a unit test so a future enum rename trips the suite rather
than silently retargeting the orchestrator.
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from typing import Any, Final

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.ExerciseType import (
    ExerciseType,
)
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.enums.IrModelType import IrModelType
from quantra_common.engine_client._generated.quantra.enums.SettlementMethod import (
    SettlementMethod,
)
from quantra_common.engine_client._generated.quantra.enums.SettlementType import (
    SettlementType,
)
from quantra_common.engine_client._generated.quantra.enums.TimeUnit import TimeUnit
from quantra_common.engine_client._generated.quantra.IndexDef import IndexDefT
from quantra_common.engine_client._generated.quantra.IndexType import IndexType
from quantra_common.engine_client._generated.quantra.PriceSwaption import (
    PriceSwaptionT,
)
from quantra_common.engine_client._generated.quantra.PriceSwaptionRequest import (
    PriceSwaptionRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceSwaptionResponse import (
    PriceSwaptionResponse,
)
from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client._generated.quantra.Swaption import SwaptionT
from quantra_common.engine_client._generated.quantra.SwaptionModelSpec import (
    SwaptionModelSpecT,
)
from quantra_common.engine_client._generated.quantra.SwaptionUnderlying import (
    SwaptionUnderlying,
)
from quantra_orchestrator.pricing._trade_fields import (
    InvalidTradeFieldError,
    read_date,
    read_date_list,
    read_enum,
    reject_unknown_keys,
)
from quantra_orchestrator.pricing._translator import (
    CurveRole,
    QuoteResolutionError,
    ResolvedMarketData,
    TranslationError,
    VolSurfaceTranslationError,
    build_pricing_from_resolved,
    float_leg_frequency,
    forwarding_index_is_overnight,
    require_priceable_model,
    resolved_curve_id,
    resolved_model_id,
    resolved_vol_surface_id,
    translate_index,
)
from quantra_orchestrator.pricing.concurrency import DEFAULT_MAX_CONCURRENCY, EngineBatch
from quantra_orchestrator.pricing.errors import map_generic_translation_error
from quantra_orchestrator.pricing.market_bundle import BundleItem, pack_request, price_bundle
from quantra_orchestrator.pricing.swap_ir.engine_io import (
    FixedLegDefaults,
    build_underlying_swap,
)
from quantra_orchestrator.pricing.swaption.errors import (
    SwaptionCurveResolutionFailedError,
    SwaptionMissingTradeFieldsError,
    SwaptionQuoteResolutionFailedError,
    SwaptionSurfaceResolutionFailedError,
)
from quantra_orchestrator.pricing.swaption.models import (
    SwaptionResult,
    SwaptionTrade,
)
from quantra_orchestrator.tracing.stages import serialize_fb_object

SWAPTION_ENGINE_RPC: Final[EngineRpc] = EngineRpc.PRICE_SWAPTION

# Economic fields with NO sensible market-convention default. Historically a
# missing key here silently priced a fixture swaption (3.5 % strike, 1M
# notional, hardcoded exercise/schedule dates). Now a hard 422
# ``swaption_missing_trade_fields`` per field.
_REQUIRED_SWAPTION_FIELDS: Final[tuple[str, ...]] = (
    "notional",
    "strike",
    "exercise_date",
    "effective_date",
    "termination_date",
)


_PRODUCT: Final[str] = "swaption"

# The engine's minimum (QuantLib needs a date set, not a single date).
_MIN_BERMUDAN_DATES: Final[int] = 2

# A Bermudan carries its exercise dates in ``exercise_dates`` instead.
_REQUIRED_BERMUDAN_FIELDS: Final[tuple[str, ...]] = (
    "notional",
    "strike",
    "exercise_dates",
    "effective_date",
    "termination_date",
)

# QuantLib's ``Settlement::checkTypeAndMethodConsistency``: a physical
# swaption settles OTC or cleared, a cash one at the collateralized cash price
# or on the par yield curve.
_SETTLEMENT_METHODS: Final[dict[int, tuple[str, ...]]] = {
    SettlementType.Physical: ("PhysicalOTC", "PhysicalCleared"),
    SettlementType.Cash: ("CollateralizedCashPrice", "ParYieldCurve"),
}


def _read_exercise_dates(body: Mapping[str, Any], *, bermudan: bool) -> list[str] | None:
    """``exercise_dates`` for a Bermudan (>= 2 dates); rejected on other styles.

    The engine checks the dates are strictly increasing and on/after the
    valuation date; the count and the shape are checked here so the caller
    gets the field-level 422 rather than an engine message.
    """

    dates = read_date_list(body, "exercise_dates", product=_PRODUCT)
    if not bermudan:
        if dates:
            raise InvalidTradeFieldError(
                product=_PRODUCT,
                field="exercise_dates",
                value=dates,
                reason=(
                    "exercise_dates is only used by a Bermudan swaption; set "
                    "exercise_type to Bermudan or use exercise_date."
                ),
            )
        return None
    if dates is None or len(dates) < _MIN_BERMUDAN_DATES:
        raise InvalidTradeFieldError(
            product=_PRODUCT,
            field="exercise_dates",
            value=dates,
            reason="a Bermudan swaption needs at least two exercise dates.",
        )
    return dates


def _read_settlement(body: Mapping[str, Any]) -> tuple[int, int]:
    """``settlement_type`` (default Physical) + ``settlement_method``.

    The method defaults to ``PhysicalOTC`` on a physical swaption (the value
    the wire always carried). A cash swaption must state its method: there is
    no neutral default between the collateralized cash price and the par
    yield curve, and the two price differently.
    """

    settlement_type = read_enum(
        body,
        "settlement_type",
        SettlementType,
        SettlementType.Physical,
        product=_PRODUCT,
    )
    allowed = _SETTLEMENT_METHODS[settlement_type]
    if settlement_type == SettlementType.Cash and body.get("settlement_method") is None:
        raise InvalidTradeFieldError(
            product=_PRODUCT,
            field="settlement_method",
            value=None,
            reason="a cash-settled swaption needs settlement_method.",
            allowed=allowed,
        )
    method = read_enum(
        body,
        "settlement_method",
        SettlementMethod,
        SettlementMethod.PhysicalOTC,
        product=_PRODUCT,
        allowed=allowed,
    )
    return settlement_type, method


def _require_trade_fields(
    body: Mapping[str, Any],
    required: tuple[str, ...],
    *,
    product: str,
) -> None:
    """Raise the typed 422 when a required economic field is absent/empty."""

    missing = [field for field in required if body.get(field) in (None, "")]
    if missing:
        raise SwaptionMissingTradeFieldsError(product=product, missing_fields=missing)


def build_swaption_request(
    trades: Sequence[SwaptionTrade],
    *,
    resolved: ResolvedMarketData,
) -> bytes:
    """Encode one batch of swaption trades as ``PriceSwaptionRequest`` bytes.

       The surrounding ``Pricing`` context (curves, vol surface, swaption model,
       index, options) is built once per batch from the caller's *resolved* market
       data via
       :func:`~quantra_orchestrator.pricing._translator.build_pricing_from_resolved`
    — faithful curves with the resolved quote values substituted
       in and a swaption vol surface carrying the resolved vol level, not a
       canonical fixture. Each trade's ``swaption`` body still overrides the
       per-trade levers (notional / strike / swap type / exercise & schedule
       dates) and the per-trade discount / forwarding curve, ``volatility`` and
       ``model`` references honour the resolved entity ids.

       The resolved graph reaches here by route-closure capture, not through
       the concurrency seam.
       Neutral translator failures are mapped onto the swaption 422 codes
       (``swaption_quote_resolution_failed`` / ``swaption_surface_resolution_failed``
       / ``swaption_curve_resolution_failed``) so the catalog is unchanged.
       Returns a finished FlatBuffers buffer ready for :meth:`EngineClient.call`.
    """

    return pack_request(build_swaption_request_object(trades, resolved=resolved))


def build_swaption_request_object(
    trades: Sequence[SwaptionTrade],
    *,
    resolved: ResolvedMarketData,
) -> PriceSwaptionRequestT:
    """The object-API request :func:`build_swaption_request` packs."""

    with _mapped_translation_errors(resolved):
        request = PriceSwaptionRequestT()
        for model in resolved.models:
            require_priceable_model(model)
        request.pricing = build_pricing_from_resolved(resolved)
        discount_curve_id, forwarding_curve_id = _resolve_curve_refs(resolved)
        vol_surface_id, model_id = _resolve_vol_and_model_refs(resolved)
        _ = resolved.forwarding_index_id  # 422 when no index was resolved
        assert resolved.index is not None  # nosec B101 - checked on the line above
        index_def = translate_index(resolved.index)
        float_frequency = float_leg_frequency(resolved)
        overnight = forwarding_index_is_overnight(resolved)
        model_type = _wire_model_type(request.pricing, model_id)
        fixed_defaults = standard_fixed_leg(index_def)
        request.swaptions = [
            _build_one_swaption(
                trade,
                model_type=model_type,
                discount_curve_id=discount_curve_id,
                forwarding_curve_id=forwarding_curve_id,
                index_def=index_def,
                float_frequency=float_frequency,
                vol_surface_id=vol_surface_id,
                model_id=model_id,
                overnight=overnight,
                fixed_defaults=fixed_defaults,
            )
            for trade in trades
        ]
        request.includeDiagnostics = False
    return request


@contextmanager
def _mapped_translation_errors(resolved: ResolvedMarketData) -> Iterator[None]:
    """Map translation failures to the swaption 422s (one place for the whole build)."""

    try:
        yield
    except QuoteResolutionError as exc:
        raise SwaptionQuoteResolutionFailedError(
            missing_canonical_ids=exc.missing_canonical_ids,
            as_of=resolved.as_of,
        ) from exc
    except TranslationError as exc:
        generic = map_generic_translation_error(exc, product=_PRODUCT)
        if generic is not None:
            raise generic from exc
        reason = str(getattr(exc, "reason", exc))
        details = getattr(exc, "details", None)
        if isinstance(exc, VolSurfaceTranslationError):
            raise SwaptionSurfaceResolutionFailedError(reason=reason, details=details) from exc
        raise SwaptionCurveResolutionFailedError(reason=reason, details=details) from exc


# The EUR swap-rate convention (annual 30/360 on TARGET against Euribor 3M/6M):
# the fixed leg of a standard EUR swaption's underlying. Used when the trade does
# not state its fixed leg and its index is Euribor 3M or 6M.
_EUR_STANDARD_FIXED_LEG: Final[FixedLegDefaults] = FixedLegDefaults(
    frequency=Frequency.Annual,
    day_counter=DayCounter.Thirty360,
    calendar=Calendar.TARGET,
)


def standard_fixed_leg(index_def: IndexDefT) -> FixedLegDefaults | None:
    """The market-standard fixed leg for a swaption on ``index_def``, when one exists.

    Only the EUR Euribor 3M / 6M swap-rate convention is built in. Any other
    index (USD SOFR, GBP SONIA, a custom IBOR) has no default: the swaption
    body must state ``fixed_leg.day_counter`` and ``fixed_leg.schedule.frequency``.
    """

    tenor = index_def.tenor
    if (
        index_def.indexType == IndexType.Ibor
        and index_def.currency == "EUR"
        and tenor is not None
        and int(tenor.unit) == TimeUnit.Months
        and int(tenor.n) in (3, 6)
    ):
        return _EUR_STANDARD_FIXED_LEG
    return None


def _wire_model_type(pricing: PricingT, model_id: str) -> int | None:
    """The ``IrModelType`` the referenced swaption model carries on the wire.

    Read off the translated ``Pricing.volatility.models`` (the exact value the
    engine receives) rather than re-deriving it from the resolved ``kind``.
    """

    volatility = pricing.volatility
    for spec in (volatility.models if volatility is not None else None) or []:
        payload = getattr(spec, "payload", None)
        if getattr(spec, "id", None) == model_id and isinstance(payload, SwaptionModelSpecT):
            return int(payload.modelType) if payload.modelType is not None else None
    return None


def _resolve_curve_refs(resolved: ResolvedMarketData) -> tuple[str, str]:
    """Return ``(discount_curve_id, forwarding_curve_id)`` by role.

    The assembler tags the resolved curves with their role; this reads the
    discount + forwarding reference ids off :class:`ResolvedMarketData`'s role
    map, replacing the older positional convention. The forwarding role falls back
    to the discount curve (the EUR single-curve case reuses one curve for both).
    A role-less caller falls back to the first translated curve so the path
    stays robust; ``build_pricing_from_resolved`` has already rejected the
    empty-curve case, so ``curves[0]`` is safe.
    """

    curves = resolved.curves
    discount_curve_id = resolved.curve_id_for_role(CurveRole.DISCOUNT) or (
        resolved_curve_id(curves[0])
    )
    forwarding_curve_id = resolved.curve_id_for_role(CurveRole.FORWARDING) or (
        resolved_curve_id(curves[1]) if len(curves) > 1 else discount_curve_id
    )
    return discount_curve_id, forwarding_curve_id


def _resolve_vol_and_model_refs(resolved: ResolvedMarketData) -> tuple[str, str]:
    """Return ``(vol_surface_id, model_id)`` from the resolved surface + model.

    The route always supplies exactly one resolved vol surface and one resolved
    swaption model (both are required fields on the assembler output), so the
    per-trade ``volatility`` / ``model`` references honour those resolved entity
    ids — the same strings the translator placed on the emitted specs, never
    ``CANONICAL_*``. An absent surface / model is defensively surfaced as the
    swaption surface-resolution 422 rather than an opaque ``IndexError``.
    """

    if not resolved.vol_surfaces:
        raise SwaptionSurfaceResolutionFailedError(
            reason="No resolved vol surface to reference in the swaption request.",
            details=[{"resolved_vol_surface_count": 0}],
        )
    if not resolved.models:
        raise SwaptionSurfaceResolutionFailedError(
            reason="No resolved swaption model to reference in the swaption request.",
            details=[{"resolved_model_count": 0}],
        )
    return (
        resolved_vol_surface_id(resolved.vol_surfaces[0]),
        resolved_model_id(resolved.models[0]),
    )


def decode_swaption_response(
    response_bytes: bytes,
    *,
    expected_count: int,
) -> list[SwaptionResult]:
    """Decode one batch of ``PriceSwaptionResponse`` bytes into typed results.

    Pulls NPV / Greeks / implied-vol / atm_forward out of each
    :class:`SwaptionResponse`. Rejects a count mismatch (engine
    returned a different number of swaptions than the orchestrator
    sent) with a ``ValueError`` — the route handler treats this as
    a generic engine-upstream failure via
    :func:`map_engine_client_error`.
    """

    if not response_bytes:
        msg = "decode_swaption_response: empty engine response."
        raise ValueError(msg)
    try:
        response = PriceSwaptionResponse.GetRootAs(response_bytes, 0)
        actual = response.SwaptionsLength()
    except Exception as exc:
        msg = f"decode_swaption_response: malformed engine response ({exc})."
        raise ValueError(msg) from exc

    if actual != expected_count:
        msg = (
            "decode_swaption_response: engine returned "
            f"{actual} result(s), expected {expected_count}."
        )
        raise ValueError(msg)

    results: list[SwaptionResult] = []
    for i in range(actual):
        swaption_response = response.Swaptions(i)
        if swaption_response is None:
            msg = f"decode_swaption_response: null swaption result at index {i}."
            raise ValueError(msg)
        # Engine >= 0.8.0: the greek / diagnostic fields are ``= null``
        # optionals (absent when the engine did not compute them, e.g. a
        # lattice model without the rebump greeks). Decode presence, never
        # ``float(None)``.
        results.append(
            SwaptionResult(
                npv=float(swaption_response.Npv()),
                vega=_decode_optional_float(swaption_response.Vega()),
                delta=_decode_optional_float(swaption_response.Delta()),
                extras={
                    "implied_volatility": _decode_optional_float(
                        swaption_response.ImpliedVolatility()
                    ),
                    "atm_forward": _decode_optional_float(swaption_response.AtmForward()),
                    "annuity": _decode_optional_float(swaption_response.Annuity()),
                    "gamma": _decode_optional_float(swaption_response.Gamma()),
                    "theta": _decode_optional_float(swaption_response.Theta()),
                    "dv01": _decode_optional_float(swaption_response.Dv01()),
                },
            )
        )
    return results


def _decode_optional_float(raw: float | None) -> float | None:
    """Decode a ``= null`` FlatBuffers double (``None`` when absent on the wire)."""

    return float(raw) if raw is not None else None


def decode_swaption_request_wire(request_bytes: bytes) -> dict[str, Any]:
    """Decode the EXACT transmitted swaption request bytes into readable JSON.

    Reads the buffer with the generated FlatBuffers reader
    (``PriceSwaptionRequestT.InitFromPackedBuf``) so the result is provably
    derived from the bytes that went on the wire, then renders it JSON-safe via
    the shared :func:`serialize_fb_object`. Best-effort: a malformed buffer
    degrades to a marker dict, never raises — tracing must never disturb a
    price. Mirrors ``decode_swap_ir_request_wire``.
    """

    try:
        request = PriceSwaptionRequestT.InitFromPackedBuf(request_bytes, 0)
    except Exception as exc:  # tracing is best-effort — never raise
        return {"__undecodable__": True, "exc_type": type(exc).__name__}
    return serialize_fb_object(request)


async def price_swaption_batch(
    engine: EngineClient,
    batch: EngineBatch[SwaptionTrade],
    *,
    resolved: ResolvedMarketData,
) -> Sequence[SwaptionResult]:
    """The per-product translator injected into the ``execute`` runner.

    One ``EngineClient.call`` per batch; the runner fans out one
    batch per :class:`ConcurrencyPolicy.plan` entry. Today's
    ``OneTradePerCall`` policy emits one batch per trade. ``resolved`` is the
    route-captured :class:`ResolvedMarketData` the route's
    ``price_batch`` lambda binds; it carries the faithful curves / quotes /
    vol surface / model the request is assembled from.
    """

    request_bytes = build_swaption_request(batch.trades, resolved=resolved)
    response_bytes = await engine.call(SWAPTION_ENGINE_RPC, request_bytes)
    return decode_swaption_response(response_bytes, expected_count=len(batch.trades))


async def price_swaption_bundle(
    engine: EngineClient,
    items: Sequence[BundleItem[SwaptionTrade]],
    *,
    max_trades: int | None = None,
    max_concurrency: int = DEFAULT_MAX_CONCURRENCY,
) -> list[SwaptionResult]:
    """Price swaptions on several resolved markets, sharing engine requests.

    Each item carries its own curves, float index, vol surface and model;
    compatible markets share a request, every swaption keeps its own
    references. Results come back in input order.
    """

    def build(trades: Sequence[SwaptionTrade], market: ResolvedMarketData) -> tuple[EngineRpc, Any]:
        return SWAPTION_ENGINE_RPC, build_swaption_request_object(trades, resolved=market)

    return await price_bundle(
        engine,
        items,
        build=build,
        trades_attr="swaptions",
        pack=pack_request,
        decode=lambda data, count, _rpc: decode_swaption_response(data, expected_count=count),
        max_trades=max_trades,
        max_concurrency=max_concurrency,
    )


_SWAPTION_KEYS: Final[tuple[str, ...]] = (
    "notional",
    "strike",
    "swap_type",
    "effective_date",
    "termination_date",
    "exercise_type",
    "exercise_date",
    "exercise_dates",
    "settlement_type",
    "settlement_method",
    "fixed_leg",
    "floating_leg",
    # Not trade inputs: the saved trade's market references and storage markers.
    "pricing",
    "seed_example",
    "local_id",
    "name",
    "description",
)


def _build_one_swaption(
    trade: SwaptionTrade,
    *,
    discount_curve_id: str,
    forwarding_curve_id: str,
    index_def: IndexDefT,
    float_frequency: int | None,
    vol_surface_id: str,
    model_id: str,
    overnight: bool = False,
    model_type: int | None = None,
    fixed_defaults: FixedLegDefaults | None = None,
) -> PriceSwaptionT:
    """Map one :class:`SwaptionTrade` to a ``PriceSwaption`` FB graph.

    The underlying swap is built exactly like ``/v1/price/swap/ir`` builds a
    swap (:func:`build_underlying_swap`): the same ``fixed_leg`` /
    ``floating_leg`` keys, conventions from the index unless stated, the
    strike as the fixed rate. The fixed leg must be stated unless the index
    has a market-standard swap convention (:func:`standard_fixed_leg`). The
    curves land on the underlying's legs (both legs discount on the one
    discount curve; the floating leg projects on the forwarding curve).
    """

    body: Mapping[str, Any] = trade.swaption or {}
    reject_unknown_keys(body, _SWAPTION_KEYS, product=_PRODUCT)
    exercise_type = read_enum(
        body,
        "exercise_type",
        ExerciseType,
        ExerciseType.European,
        product=_PRODUCT,
    )
    bermudan = exercise_type == ExerciseType.Bermudan
    if (
        exercise_type != ExerciseType.European
        and model_type is not None
        and model_type != IrModelType.HullWhiteLattice
    ):
        # Black / Bachelier engines value European exercise only.
        raise InvalidTradeFieldError(
            product=_PRODUCT,
            field="exercise_type",
            value=body.get("exercise_type"),
            reason=(
                "Bermudan and American exercise need a HullWhiteLattice swaption model; "
                "Black / ShiftedBlack / Bachelier price European exercise only."
            ),
            allowed=["European"],
        )
    # A Bermudan states its dates in ``exercise_dates``; ``exercise_date`` is
    # then optional (the portal sends the first Bermudan date there).
    required = _REQUIRED_BERMUDAN_FIELDS if bermudan else _REQUIRED_SWAPTION_FIELDS
    _require_trade_fields(body, required, product=_PRODUCT)
    exercise_date = (
        read_date(body, "exercise_date", product=_PRODUCT)
        if body.get("exercise_date") not in (None, "")
        else None
    )
    exercise_dates = _read_exercise_dates(body, bermudan=bermudan)
    settlement_type, settlement_method = _read_settlement(body)

    underlying = build_underlying_swap(
        body,
        product=_PRODUCT,
        rate_key="strike",
        discount_curve_id=discount_curve_id,
        forwarding_curve_id=forwarding_curve_id,
        index_def=index_def,
        float_frequency=float_frequency,
        overnight=overnight,
        fixed_defaults=fixed_defaults,
    )

    swaption = SwaptionT()
    swaption.exerciseType = exercise_type
    swaption.settlementType = settlement_type
    swaption.settlementMethod = settlement_method
    swaption.exerciseDate = exercise_date
    swaption.exerciseDates = exercise_dates
    swaption.underlyingType = (
        SwaptionUnderlying.OisSwap if overnight else SwaptionUnderlying.VanillaSwap
    )
    swaption.underlying = underlying

    price_swaption = PriceSwaptionT()
    price_swaption.swaption = swaption
    price_swaption.volatility = vol_surface_id
    price_swaption.model = model_id
    return price_swaption


__all__ = [
    "SWAPTION_ENGINE_RPC",
    "build_swaption_request",
    "decode_swaption_response",
    "price_swaption_batch",
]
