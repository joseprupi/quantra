"""Engine wire-layer for the FX-forward pricing path (engine >= 0.9.0).

* :func:`build_fx_forward_request` — one :class:`EngineBatch[FxForwardTrade]`
  → ``PriceFxForwardRequest`` bytes. The ``Pricing`` context comes from the
  shared :func:`build_pricing_from_resolved` (curves with quote substitution,
  explicit indices, ``Pricing.fx.spots[]`` from the resolved FX spots).
* :func:`decode_fx_forward_response` — ``PriceFxForwardResponse`` bytes →
  one :class:`FxForwardResult` per trade (``docs/http-api.md`` § "FX forward"
  / Response: no field is optional, a ``0.0`` is a computed zero; the two
  dates are read presence-aware).
* :func:`price_fx_forward_batch` — the ``price_batch=`` translator.

Trade-body mapping (``/v1`` → engine ``PriceFxForward``):

===========================  ==========================================
``/v1`` trade key            engine field
===========================  ==========================================
``base_currency``            ``fx_forward.base_currency``
``quote_currency``           ``fx_forward.quote_currency``
``base_notional``|``notional`` ``fx_forward.base_notional``
``forward_rate``             ``fx_forward.forward_rate``
``maturity_date``            ``fx_forward.maturity_date``
``direction``                ``fx_forward.direction`` (``BuyBase``/``SellBase``)
``fx_spot``                  ``fx_spot`` (resolved spot id; the only spot when omitted)
``base_discounting_curve``   ``base_discounting_curve`` (resolved curve id)
``quote_discounting_curve``  ``quote_discounting_curve`` (resolved curve id)
``reporting_currency``       ``reporting_currency`` (default: the quote ccy)
===========================  ==========================================
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Final

import flatbuffers

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client._generated.quantra.enums.FxDirection import FxDirection
from quantra_common.engine_client._generated.quantra.FxForward import FxForwardT
from quantra_common.engine_client._generated.quantra.PriceFxForward import PriceFxForwardT
from quantra_common.engine_client._generated.quantra.PriceFxForwardRequest import (
    PriceFxForwardRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceFxForwardResponse import (
    PriceFxForwardResponse,
)
from quantra_orchestrator.pricing._trade_fields import (
    InvalidTradeFieldError,
    read_date,
    read_number,
    reject_unknown_keys,
)
from quantra_orchestrator.pricing._translator import (
    AsOfMismatchError,
    CurveTranslationError,
    FxSpotTranslationError,
    QuoteResolutionError,
    ResolvedMarketData,
    build_pricing_from_resolved,
    resolved_curve_id,
    resolved_fx_spot_id,
)
from quantra_orchestrator.pricing.concurrency import EngineBatch
from quantra_orchestrator.pricing.errors import as_of_mismatch_error
from quantra_orchestrator.pricing.fx_forward.errors import (
    FxForwardCurveResolutionFailedError,
    FxForwardFxSpotResolutionFailedError,
    FxForwardMissingTradeFieldsError,
    FxForwardQuoteResolutionFailedError,
)
from quantra_orchestrator.pricing.fx_forward.models import (
    FxForwardResult,
    FxForwardTrade,
)
from quantra_orchestrator.tracing.stages import serialize_fb_object

FX_FORWARD_ENGINE_RPC: Final[EngineRpc] = EngineRpc.PRICE_FX_FORWARD

_DIRECTIONS: Final[dict[str, int]] = {
    "buybase": FxDirection.BuyBase,
    "sellbase": FxDirection.SellBase,
}
_REQUIRED_FIELDS: Final[tuple[str, ...]] = (
    "base_currency",
    "quote_currency",
    "direction",
    "forward_rate",
    "maturity_date",
    "base_discounting_curve",
    "quote_discounting_curve",
)


_PRODUCT: Final[str] = "fx_forward"
_FX_FORWARD_KEYS: Final[tuple[str, ...]] = (
    "base_currency",
    "quote_currency",
    "direction",
    "forward_rate",
    "maturity_date",
    "base_notional",
    "notional",
    "base_discounting_curve",
    "quote_discounting_curve",
    "fx_spot",
    "reporting_currency",
    # Not trade inputs: the saved trade's market references and storage markers.
    "pricing",
    "seed_example",
    "local_id",
    "name",
    "description",
)


def _base_notional(body: Mapping[str, Any]) -> float:
    """``base_notional`` (alias ``notional``): required, > 0; both given must agree."""

    key = "base_notional" if body.get("base_notional") is not None else "notional"
    both = body.get("base_notional") is not None and body.get("notional") is not None
    if both and body.get("base_notional") != body.get("notional"):
        raise InvalidTradeFieldError(
            product=_PRODUCT,
            field="notional",
            value=body.get("notional"),
            reason="disagrees with base_notional; send one of them.",
        )
    return read_number(body, key, product=_PRODUCT, positive=True)


def _ref_id(raw: object) -> str | None:
    candidate = raw.get("id") if isinstance(raw, Mapping) else raw
    return candidate if isinstance(candidate, str) and candidate else None


def _match_curve(resolved: ResolvedMarketData, raw: object, field: str, currency: str) -> str:
    """Map the trade's curve ref (id / name) onto a resolved curve's engine id.

    A curve that states its currency must be in the leg's currency: exchanging
    the base and quote discount curves would invert the forward points.
    """

    wanted = _ref_id(raw)
    if wanted is None:
        raise FxForwardMissingTradeFieldsError(missing_fields=[field])
    for curve in resolved.curves:
        if resolved_curve_id(curve) == wanted or curve.name == wanted:
            curve_ccy = getattr(curve, "currency", None)
            if isinstance(curve_ccy, str) and curve_ccy and curve_ccy.upper() != currency.upper():
                raise InvalidTradeFieldError(
                    product=_PRODUCT,
                    field=field,
                    value=wanted,
                    reason=(
                        f"curve {curve.name!r} is in {curve_ccy}; the {field} must be "
                        f"a {currency} curve."
                    ),
                )
            return resolved_curve_id(curve)
    raise FxForwardCurveResolutionFailedError(
        reason=(
            f"FX forward ``{field}`` {wanted!r} names no resolved curve "
            f"(resolved: {', '.join(resolved_curve_id(c) for c in resolved.curves)})."
        ),
        details=[{"field": field, "value": wanted}],
    )


def _match_spot(resolved: ResolvedMarketData, raw: object) -> str:
    wanted = _ref_id(raw)
    if wanted is None:
        if len(resolved.fx_spots) == 1:
            return resolved_fx_spot_id(resolved.fx_spots[0])
        raise FxForwardMissingTradeFieldsError(
            missing_fields=["fx_spot"],
            reason=(
                "FX forward ``fx_spot`` is required when the request resolves "
                f"{len(resolved.fx_spots)} FX spots."
            ),
        )
    for spot in resolved.fx_spots:
        if resolved_fx_spot_id(spot) == wanted or spot.name == wanted:
            return resolved_fx_spot_id(spot)
    raise FxForwardFxSpotResolutionFailedError(
        reason=(
            f"FX forward ``fx_spot`` {wanted!r} names no resolved FX spot "
            f"(resolved: {', '.join(resolved_fx_spot_id(s) for s in resolved.fx_spots)})."
        ),
        details=[{"field": "fx_spot", "value": wanted}],
    )


def _build_one(trade: FxForwardTrade, resolved: ResolvedMarketData) -> PriceFxForwardT:
    body: Mapping[str, Any] = trade.fx_forward or {}
    reject_unknown_keys(body, _FX_FORWARD_KEYS, product=_PRODUCT)
    missing = [f for f in _REQUIRED_FIELDS if body.get(f) in (None, "")]
    if body.get("base_notional") is None and body.get("notional") is None:
        missing.append("base_notional")
    if missing:
        raise FxForwardMissingTradeFieldsError(missing_fields=missing)

    raw_direction = body["direction"]
    direction = _DIRECTIONS.get(raw_direction.lower()) if isinstance(raw_direction, str) else None
    if direction is None:
        raise InvalidTradeFieldError(
            product=_PRODUCT,
            field="direction",
            value=raw_direction,
            reason="expected BuyBase or SellBase.",
            allowed=["BuyBase", "SellBase"],
        )
    forward_rate = read_number(body, "forward_rate", product=_PRODUCT, positive=True)
    base_notional = _base_notional(body)
    maturity_str = read_date(body, "maturity_date", product=_PRODUCT)

    base_ccy = str(body["base_currency"])
    quote_ccy = str(body["quote_currency"])
    reporting = str(body.get("reporting_currency") or quote_ccy)
    if reporting not in (base_ccy, quote_ccy):
        raise FxForwardMissingTradeFieldsError(
            missing_fields=["reporting_currency"],
            reason=(
                f"FX forward ``reporting_currency`` must be {base_ccy} or {quote_ccy} "
                f"(got {reporting!r})."
            ),
        )

    fwd = FxForwardT()
    fwd.baseCurrency = base_ccy
    fwd.quoteCurrency = quote_ccy
    fwd.baseNotional = base_notional
    fwd.forwardRate = forward_rate
    fwd.maturityDate = maturity_str
    fwd.direction = direction

    price = PriceFxForwardT()
    price.fxForward = fwd
    price.fxSpot = _match_spot(resolved, body.get("fx_spot"))
    price.baseDiscountingCurve = _match_curve(
        resolved, body.get("base_discounting_curve"), "base_discounting_curve", base_ccy
    )
    price.quoteDiscountingCurve = _match_curve(
        resolved, body.get("quote_discounting_curve"), "quote_discounting_curve", quote_ccy
    )
    price.reportingCurrency = reporting
    return price


def build_fx_forward_request(
    trades: Sequence[FxForwardTrade], *, resolved: ResolvedMarketData
) -> bytes:
    """Encode one batch of FX forwards as ``PriceFxForwardRequest`` bytes."""

    request = build_fx_forward_request_object(trades, resolved=resolved)
    builder = flatbuffers.Builder(2048)
    # ForceDefaults: the engine requires every set field explicit on the wire
    # (``FxDirection.BuyBase == 0``, ``spot_days == 0``, ``end_of_month == false``
    # must all land).
    builder.ForceDefaults(True)
    builder.Finish(request.Pack(builder))
    return bytes(builder.Output())


def build_fx_forward_request_object(
    trades: Sequence[FxForwardTrade], *, resolved: ResolvedMarketData
) -> PriceFxForwardRequestT:
    """The object-API request :func:`build_fx_forward_request` packs."""

    request = PriceFxForwardRequestT()
    try:
        request.pricing = build_pricing_from_resolved(resolved)
    except QuoteResolutionError as exc:
        raise FxForwardQuoteResolutionFailedError(
            missing_canonical_ids=exc.missing_canonical_ids, as_of=resolved.as_of
        ) from exc
    except AsOfMismatchError as exc:
        raise as_of_mismatch_error(exc, product=_PRODUCT) from exc
    except FxSpotTranslationError as exc:
        raise FxForwardFxSpotResolutionFailedError(reason=exc.reason, details=exc.details) from exc
    except CurveTranslationError as exc:
        raise FxForwardCurveResolutionFailedError(reason=exc.reason, details=exc.details) from exc
    request.fxForwards = [_build_one(trade, resolved) for trade in trades]
    return request


def _decode_str(raw: bytes | None) -> str | None:
    return raw.decode("utf-8") if raw is not None else None


def decode_fx_forward_response(
    response_bytes: bytes, *, expected_count: int, reporting_currencies: Sequence[str]
) -> list[FxForwardResult]:
    """Decode ``PriceFxForwardResponse`` bytes into typed results (request order)."""

    if not response_bytes:
        msg = "decode_fx_forward_response: empty engine response."
        raise ValueError(msg)
    try:
        response = PriceFxForwardResponse.GetRootAs(response_bytes, 0)
        actual = response.FxForwardsLength()
    except Exception as exc:
        msg = f"decode_fx_forward_response: malformed engine response ({exc})."
        raise ValueError(msg) from exc
    if actual != expected_count:
        msg = (
            "decode_fx_forward_response: engine returned "
            f"{actual} result(s), expected {expected_count}."
        )
        raise ValueError(msg)
    results: list[FxForwardResult] = []
    for i in range(actual):
        row = response.FxForwards(i)
        if row is None:
            msg = f"decode_fx_forward_response: null result at index {i}."
            raise ValueError(msg)
        results.append(
            FxForwardResult(
                npv=float(row.Npv()),
                reporting_currency=reporting_currencies[i] if i < len(reporting_currencies) else "",
                fair_forward_rate=float(row.FairForwardRate()),
                forward_points=float(row.ForwardPoints()),
                base_leg_pv=float(row.BaseLegPv()),
                quote_leg_pv=float(row.QuoteLegPv()),
                fx_spot_used=float(row.FxSpotUsed()),
                spot_date=_decode_str(row.SpotDate()),
                maturity_date=_decode_str(row.MaturityDate()),
            )
        )
    return results


def decode_fx_forward_request_wire(request_bytes: bytes) -> dict[str, Any]:
    """Decode the EXACT transmitted request bytes into a readable JSON view (trace)."""

    try:
        request = PriceFxForwardRequestT.InitFromPackedBuf(request_bytes, 0)
    except Exception as exc:  # tracing is best-effort — never raise
        return {"__undecodable__": True, "exc_type": type(exc).__name__}
    return serialize_fb_object(request)


def reporting_currency_of(trade: FxForwardTrade) -> str:
    body = trade.fx_forward or {}
    return str(body.get("reporting_currency") or body.get("quote_currency") or "")


async def price_fx_forward_batch(
    engine: EngineClient, batch: EngineBatch[FxForwardTrade], *, resolved: ResolvedMarketData
) -> Sequence[FxForwardResult]:
    request_bytes = build_fx_forward_request(batch.trades, resolved=resolved)
    response_bytes = await engine.call(FX_FORWARD_ENGINE_RPC, request_bytes)
    return decode_fx_forward_response(
        response_bytes,
        expected_count=len(batch.trades),
        reporting_currencies=[reporting_currency_of(t) for t in batch.trades],
    )


__all__ = [
    "FX_FORWARD_ENGINE_RPC",
    "build_fx_forward_request",
    "build_fx_forward_request_object",
    "decode_fx_forward_request_wire",
    "decode_fx_forward_response",
    "price_fx_forward_batch",
]
