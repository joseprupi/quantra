"""Equity vol from option quotes: forwards → surface → validation (thin engine proxies).

* ``POST /v1/calibrate-implied-forwards`` → engine ``CalibrateImpliedForwards``
* ``POST /v1/calibrate-vol-surface``      → engine ``CalibrateVolSurface``
  (``AndreasenHuge`` | ``SviPerExpiry`` | ``Ssvi``)
* ``POST /v1/validate-vol-surface``       → engine ``ValidateVolSurface``

The engine computes; the platform resolves and proxies. Per request the
platform builds the engine's market from what it owns:

* the ``OptionQuoteSheet`` — from the option-quote table (``sheet_ref``, see
  :mod:`quantra_orchestrator.api.option_quotes`) or inline (pasted);
* the spot — the table rows' underlying bid/ask mid, a given value, or a
  market-data series (``spot_quote_id``) resolved at the as-of date;
* the discounting curve — a saved ``app.curves`` row or an inline curve,
  translated like every pricing route (quote ids resolved from MD);
* the ``EquityUnderlyingSpec`` the sheet references (spot quote + dividend
  curve: a flat 0 % placeholder, which the forward fit ignores, or for
  validation the dividend curve the forward step returned);
* for validation, the surface under test (a saved vol surface or an inline
  engine payload), translated by the shared translator.

The engine blocks (``filter``, ``forwards``, ``output_grid``, ``svi``,
``ssvi``, ``checks``, ``simulation``, ``bands``) are passed through in the
engine's JSON shape via :mod:`quantra_common.engine_client.fb_json`, and the
engine's response comes back VERBATIM under ``result`` (decoded from the
FlatBuffers response with presence kept: identical to the engine's HTTP JSON),
next to ``inputs`` (what the platform resolved) and ``request_id`` (the trace
id). Calibration responses add ready-to-save bodies (``dividend_curve`` for
``POST /v1/curves``, ``save[]`` for ``POST /v1/vol-surfaces``: the engine
payload as returned + ``provenance``).

Traces: the timeline records every stage like the other routes, but never the
option quotes themselves (licensed data): the request view replaces the
sheet's lines by their count and the response view is a summary.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from typing import Any, Final
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_common.demo_examples import add_months
from quantra_common.engine_client import EngineClient, EngineClientError, EngineRpc
from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client._generated.quantra.RatesMarketData import RatesMarketDataT
from quantra_common.engine_client._generated.quantra.VolatilityMarketData import (
    VolatilityMarketDataT,
)
from quantra_common.engine_client.fb_json import FbJsonError, decode, from_json, pack
from quantra_common.md_client import MdClient
from quantra_orchestrator.api.equity_vol_errors import (
    EquityVolInvalidRequestError,
    EquityVolSurfaceNotFoundError,
    EquityVolSurfaceUnsupportedError,
)
from quantra_orchestrator.api.equity_vol_models import (
    CalibrateForwardsRequest,
    CalibrateSurfaceRequest,
    EquityVolMarket,
    ValidateSurfaceRequest,
)
from quantra_orchestrator.api.option_quotes import (
    build_table_sheet,
    get_option_quotes_engine,
    get_optional_md_cache,
)
from quantra_orchestrator.api.version import ENGINE_VERSION
from quantra_orchestrator.api.vol_tools import _resolve_pricing, _resolve_quotes
from quantra_orchestrator.api.vol_tools_models import PricingInput
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import AppDbUnavailableError
from quantra_orchestrator.engine import get_engine_client, map_engine_client_error
from quantra_orchestrator.errors import internal_error_for_trace
from quantra_orchestrator.md import get_md_client
from quantra_orchestrator.md.index_closes import spot_index_series
from quantra_orchestrator.md.option_quotes import SPOT_GIVEN
from quantra_orchestrator.pricing._translator import (
    TranslationError,
    translate_vol_surface,
)
from quantra_orchestrator.pricing.equity_options.models import CurveRef
from quantra_orchestrator.pricing.swaption.models import ResolvedVolSurface
from quantra_orchestrator.settings import OrchestratorSettings, get_orchestrator_settings
from quantra_orchestrator.tracing import (
    STAGE_ENGINE_REQUEST,
    TraceRecorder,
    elapsed_ms,
    record_engine_error,
    record_engine_response,
    record_error_stage,
    record_input,
    record_load_entities,
    start_trace,
)

router = APIRouter(prefix="/v1", tags=["equity-vol"])

_PRODUCT_FORWARDS: Final[str] = "implied_forwards"
_PRODUCT_SURFACE: Final[str] = "vol_surface_calibration"
_PRODUCT_VALIDATE: Final[str] = "vol_surface_validation"
_EQUITY_VOL_KINDS: Final[frozenset[str]] = frozenset({"BlackVolSpec", "SviVolSpec", "SsviVolSpec"})
_FLAT_DIVIDEND_HORIZON_YEARS: Final[int] = 30
_PROVENANCE_KEY: Final[str] = "provenance"

_ERR_RESPONSES: dict[int | str, dict[str, str]] = {
    401: {"description": "Missing or invalid credentials."},
    404: {"description": "Option quotes or a saved surface / curve not found."},
    422: {
        "description": (
            "equity_vol_invalid_request (an engine block does not fit the engine "
            "schema; the path is named) | equity_vol_surface_unsupported | "
            "option_quotes_invalid | vol_tool_* (curve / quote resolution) | "
            "engine_invalid_request (the engine's own 400, text verbatim)."
        )
    },
    502: {"description": "Engine failure."},
    503: {"description": "Option-quote table, MD service or engine unavailable."},
}


# ---------------------------------------------------------------------------
# Market assembly
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class _Sheet:
    as_of: date
    sheet: dict[str, Any]
    spot: dict[str, Any]
    source: dict[str, Any]
    licensed: bool


@dataclass(slots=True)
class _Market:
    sheet: _Sheet
    pricing: PricingT
    underlying_id: str
    discounting_curve_id: str
    dividend_curve_id: str
    curve_names: list[str] = field(default_factory=list)

    def inputs(self) -> dict[str, Any]:
        src = self.sheet.source
        return {
            "as_of_date": self.sheet.as_of.isoformat(),
            "underlying_id": self.underlying_id,
            "spot": self.sheet.spot["value"],
            "spot_from": src.get("spot_from"),
            "discounting_curve": self.discounting_curve_id,
            "dividend_curve": self.dividend_curve_id,
            "sheet": _sheet_summary(self.sheet),
        }


def _sheet_summary(sheet: _Sheet) -> dict[str, Any]:
    src = sheet.source
    return {
        "id": sheet.sheet.get("id"),
        "lines": len(sheet.sheet.get("quotes") or []),
        "expiries": src.get("expiries"),
        "snapshot": src.get("snapshot"),
        "root_used": src.get("root_used"),
        "underlying": src.get("underlying"),
        "quote_date": sheet.as_of.isoformat(),
        "licensed": sheet.licensed,
        "source": src.get("source"),
        "license": src.get("license"),
    }


async def _resolve_sheet(market: EquityVolMarket, request: Request, md_client: MdClient) -> _Sheet:
    if market.sheet_ref is not None:
        ref = market.sheet_ref
        spot, spot_from = market.spot, None
        if market.spot_quote_id:
            # A market-data spot series wins over the file and the index close.
            spot = await _spot_from_series(market.spot_quote_id, ref.quote_date, md_client)
            spot_from = f"market data {market.spot_quote_id}"
        settings_dep = request.app.dependency_overrides.get(
            get_orchestrator_settings, get_orchestrator_settings
        )
        body = await build_table_sheet(
            get_option_quotes_engine(request),
            underlying=ref.underlying,
            quote_date=ref.quote_date,
            snapshot=ref.snapshot,
            root=ref.root,
            min_days_to_expiry=ref.min_days_to_expiry,
            underlying_id=ref.underlying_id,
            spot=spot,
            spot_from=spot_from,
            md_client=md_client,
            index_series=spot_index_series(settings_dep().option_spot_index_series),
            md_cache=get_optional_md_cache(request),
        )
        as_of = date.fromisoformat(body["as_of_date"])
        if market.as_of_date is not None and market.as_of_date != as_of:
            raise EquityVolInvalidRequestError(
                reason=(
                    f"as_of_date {market.as_of_date.isoformat()} differs from the sheet's "
                    f"quote date {as_of.isoformat()}."
                ),
                details=[{"field": "as_of_date"}],
            )
        source = dict(body["source"])
        source["underlying"] = ref.underlying
        sheet = _Sheet(
            as_of=as_of,
            sheet=body["sheet"],
            spot=body["spot"],
            source=source,
            licensed=bool(body["licensed"]),
        )
    else:
        assert market.sheet is not None
        assert market.as_of_date is not None
        _check_engine_block("OptionQuoteSheet", market.sheet, "sheet")
        underlying = str(market.sheet.get("underlying_id") or "")
        sheet = _Sheet(
            as_of=market.as_of_date,
            sheet=dict(market.sheet),
            spot={
                "id": f"{underlying}_SPOT",
                "kind": "Price",
                "value": market.spot,
                "quote_type": "Curve",
            },
            source={
                "spot_from": SPOT_GIVEN,
                "expiries": sorted({str(q.get("expiry")) for q in market.sheet.get("quotes", [])}),
                "source": "pasted",
            },
            licensed=False,
        )
    if market.sheet_ref is None:
        if market.spot_quote_id:
            value = await _spot_from_series(market.spot_quote_id, sheet.as_of, md_client)
            sheet.spot = {**sheet.spot, "value": value}
            sheet.source = {**sheet.source, "spot_from": f"market data {market.spot_quote_id}"}
        elif market.spot is not None:
            sheet.spot = {**sheet.spot, "value": float(market.spot)}
    return sheet


async def _spot_from_series(quote_id: str, as_of: date, md_client: MdClient) -> float:
    found, misses = await _resolve_quotes([quote_id], as_of, md_client)
    if misses or not found:
        raise EquityVolInvalidRequestError(
            reason=f"Spot series {quote_id!r} has no value at {as_of.isoformat()}.",
            details=[{"field": "spot_quote_id", "quote_id": quote_id}],
        )
    return float(found[0].value)


def _check_engine_block(table: str, value: dict[str, Any], path: str) -> Any:  # noqa: ANN401
    try:
        return from_json(table, value, path=path)
    except FbJsonError as exc:
        raise EquityVolInvalidRequestError(
            reason=f"{path} is not a valid engine {table}: {exc}",
            details=[{"path": exc.path, "table": table}],
        ) from exc


def _ro_engine(request: Request) -> AsyncEngine:
    engine: AsyncEngine | None = getattr(request.app.state, "app_ro_engine", None)
    if engine is None:
        raise AppDbUnavailableError(role="ro")
    return engine


async def _curve_dict(
    ref: CurveRef, *, request: Request, owner_uid: str, role: str
) -> dict[str, Any]:
    """A saved / inline curve in the inline shape the vol-tool translator reads."""

    if ref.id is not None and ref.points is None:
        sql = text(
            "SELECT id::text AS id, name, currency, day_counter, helper_kind, "
            "reference_date, points, body FROM app.curves "
            "WHERE id = :id AND owner_uid = :owner AND deleted_at IS NULL"
        )
        async with _ro_engine(request).connect() as conn:
            row = (
                (await conn.execute(sql, {"id": str(ref.id), "owner": owner_uid}))
                .mappings()
                .one_or_none()
            )
        if row is None:
            raise EquityVolSurfaceNotFoundError(
                reason=f"{role} curve {ref.id} not found.",
                details=[{"curve_id": str(ref.id), "role": role}],
            )
        body = row["body"] if isinstance(row["body"], dict) else {}
        reference = row["reference_date"]
        return {
            **body,
            "name": str(row["id"]),
            "currency": row["currency"],
            "day_counter": row["day_counter"],
            "helper_kind": row["helper_kind"],
            "reference_date": reference.isoformat() if reference is not None else None,
            "points": list(row["points"] or []),
        }
    if ref.name is None or ref.points is None:
        raise EquityVolInvalidRequestError(
            reason=f"Inline {role} curve needs ``name`` and ``points``.",
            details=[{"role": role}],
        )
    return {
        **(ref.body or {}),
        "name": ref.name,
        "currency": ref.currency,
        "day_counter": ref.day_counter,
        "helper_kind": ref.helper_kind,
        "reference_date": ref.reference_date.isoformat() if ref.reference_date else None,
        "points": list(ref.points),
    }


def _flat_dividend_curve(curve_id: str, as_of: date) -> dict[str, Any]:
    """The flat 0 % ``InterpolatedZero`` placeholder the engine docs prescribe."""

    end = add_months(as_of, 12 * _FLAT_DIVIDEND_HORIZON_YEARS)
    point = {"zero_rate": 0.0, "compounding": "Continuous", "frequency": "Annual"}
    return {
        "id": curve_id,
        "day_counter": "Actual365Fixed",
        "interpolator": "Linear",
        "bootstrap_trait": "InterpolatedZero",
        "reference_date": as_of.isoformat(),
        "points": [
            {"point_type": "ZeroRatePoint", "point": {"date": as_of.isoformat(), **point}},
            {"point_type": "ZeroRatePoint", "point": {"date": end.isoformat(), **point}},
        ],
    }


async def _build_market(
    market: EquityVolMarket,
    *,
    request: Request,
    owner_uid: str,
    md_client: MdClient,
    dividend_curve: CurveRef | None = None,
    dividend_curve_spec: dict[str, Any] | None = None,
) -> _Market:
    sheet = await _resolve_sheet(market, request, md_client)
    underlying_id = str(sheet.sheet.get("underlying_id") or "")

    curves = [
        await _curve_dict(
            market.discounting_curve, request=request, owner_uid=owner_uid, role="discounting"
        )
    ]
    if dividend_curve is not None:
        curves.append(
            await _curve_dict(dividend_curve, request=request, owner_uid=owner_uid, role="dividend")
        )
    pricing = await _resolve_pricing(
        PricingInput(
            as_of_date=sheet.as_of.isoformat(),
            curves=curves,
            indices=market.indices,
        ),
        md_client=md_client,
    )
    if pricing.rates is None:
        pricing.rates = RatesMarketDataT()
        pricing.rates.curves = []
    discounting_id = str(curves[0]["name"])

    if dividend_curve is not None:
        dividend_id = str(curves[1]["name"])
    else:
        spec = dividend_curve_spec or _flat_dividend_curve(
            f"{underlying_id}_DIV_FLAT0", sheet.as_of
        )
        ts = _check_engine_block("TermStructure", spec, "dividend_curve_spec")
        raw_id = spec.get("id") if isinstance(spec, dict) else None
        if not isinstance(raw_id, str) or not raw_id.strip():
            raise EquityVolInvalidRequestError(
                reason="dividend_curve_spec.id is required (the curve id the surface refers to)."
            )
        dividend_id = raw_id
        pricing.rates.curves = [*(pricing.rates.curves or []), ts]

    pricing.quotes = [
        *(pricing.quotes or []),
        _check_engine_block("QuoteSpec", sheet.spot, "spot"),
    ]
    pricing.equity = _check_engine_block(
        "EquityMarketData",
        {
            "equity_underlyings": [
                {
                    "id": underlying_id,
                    "currency": market.currency,
                    "spot_quote_id": sheet.spot["id"],
                    "dividend_yield_curve_id": dividend_id,
                }
            ]
        },
        "equity",
    )
    return _Market(
        sheet=sheet,
        pricing=pricing,
        underlying_id=underlying_id,
        discounting_curve_id=discounting_id,
        dividend_curve_id=dividend_id,
        curve_names=[str(c["name"]) for c in curves],
    )


# ---------------------------------------------------------------------------
# Engine call + trace
# ---------------------------------------------------------------------------


def _withhold_quotes(decoded: dict[str, Any]) -> dict[str, Any]:
    """The engine request view for the trace: no option quotes, no per-line drops."""

    out = dict(decoded)
    forwards = out.get("forwards")
    if isinstance(forwards, list):
        out["forwards"] = [
            {**f, "dropped": len(f.get("dropped") or [])} if isinstance(f, dict) else f
            for f in forwards
        ]
    for key in ("sheet", "quotes"):
        block = out.get(key)
        if isinstance(block, dict) and isinstance(block.get("quotes"), list):
            out[key] = {
                **block,
                "quotes": {
                    "lines": len(block["quotes"]),
                    "withheld": "option quotes are not stored in traces",
                },
            }
    return out


async def _call_engine(
    *,
    trace: TraceRecorder,
    engine_client: EngineClient,
    rpc: EngineRpc,
    root: object,
    summarize: Callable[[dict[str, Any]], dict[str, Any]],
) -> dict[str, Any]:
    request_bytes = pack(root)
    if trace.enabled:
        try:
            view: dict[str, Any] = _withhold_quotes(decode(f"{rpc.value}Request", request_bytes))
        except Exception as exc:  # tracing is best-effort
            view = {"__undecodable__": True, "exc_type": type(exc).__name__}
        trace.stage(
            STAGE_ENGINE_REQUEST,
            {"rpc": rpc.value, "request_bytes": len(request_bytes), "decoded": view},
            summary=f"{rpc.value}: {len(request_bytes)} bytes",
        )
    started = time.monotonic()
    try:
        response_bytes = await engine_client.call(rpc, request_bytes)
    except EngineClientError as exc:
        record_engine_error(trace, exc, duration_ms=elapsed_ms(started))
        raise map_engine_client_error(exc) from exc
    result = decode(f"{rpc.value}Response", response_bytes)
    record_engine_response(trace, summarize(result), duration_ms=elapsed_ms(started))
    return result


def _start(
    http_request: Request,
    ctx: AuthContext,
    settings: OrchestratorSettings,
    product: str,
    payload: EquityVolMarket,
) -> TraceRecorder:
    rw_engine: AsyncEngine | None = getattr(http_request.app.state, "app_rw_engine", None)
    trace = start_trace(
        http_request, owner_uid=ctx.uid, rw_engine=rw_engine, settings=settings, product=product
    )
    params: dict[str, Any] = {
        "sheet_ref": payload.sheet_ref.model_dump(mode="json") if payload.sheet_ref else None,
        "inline_sheet_lines": len(payload.sheet.get("quotes", [])) if payload.sheet else None,
        "as_of_date": payload.as_of_date.isoformat() if payload.as_of_date else None,
        "currency": payload.currency,
        "filter": payload.filter,
    }
    for key in (
        "method",
        "weighting",
        "output_grid",
        "svi",
        "ssvi",
        "checks",
        "simulation",
        "bands",
    ):
        if hasattr(payload, key):
            params[key] = getattr(payload, key)
    record_input(trace, product=product, params=params)
    return trace


def _record_market(trace: TraceRecorder, market: _Market, started: float) -> None:
    record_load_entities(
        trace,
        {"curve_names": market.curve_names, **market.inputs()},
        duration_ms=elapsed_ms(started),
    )


def _engine_request(table: str, market: _Market, body: dict[str, Any]) -> Any:  # noqa: ANN401
    """The engine request: ``body`` (engine JSON, ``None`` = absent) + the built pricing."""

    present = {k: v for k, v in body.items() if v is not None}
    try:
        return from_json(table, present, objects={"pricing": market.pricing})
    except FbJsonError as exc:
        raise EquityVolInvalidRequestError(
            reason=f"{exc.path} does not fit the engine's {table}: {exc.message}",
            details=[{"path": exc.path, "table": table}],
        ) from exc


# ---------------------------------------------------------------------------
# Summaries (trace view of the engine response: no quote-level data)
# ---------------------------------------------------------------------------


def _expiry_summary(result: dict[str, Any]) -> list[dict[str, Any]]:
    keys = (
        "expiry",
        "usable",
        "forward",
        "implied_dividend_yield",
        "quotes_used",
        "quotes_dropped",
        "dropped_reason",
    )
    return [{k: e[k] for k in keys if k in e} for e in result.get("expiries", [])]


def _summarize_forwards(result: dict[str, Any]) -> dict[str, Any]:
    return {"spot": result.get("spot"), "expiries": _expiry_summary(result)}


def _summarize_surface(result: dict[str, Any]) -> dict[str, Any]:
    keys = (
        "method",
        "weighting",
        "forwards_source",
        "arbitrage_free",
        "arbitrage_free_svi",
        "arbitrage_free_ssvi",
        "svi_local_vol_refit_action",
    )
    out = {k: result[k] for k in keys if k in result}
    out["grid"] = [len(result.get("grid_expiries", [])), len(result.get("grid_strikes", []))]
    out["expiries"] = _expiry_summary(result)
    return out


def _summarize_validation(result: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {"inputs_echo": result.get("inputs_echo")}
    for block in ("fit", "arbitrage", "simulation"):
        part = result.get(block)
        if isinstance(part, dict):
            out[block] = {
                k: part[k]
                for k in (
                    "verdict",
                    "count",
                    "inside",
                    "within_noise",
                    "rms_vol_error",
                    "max_abs_vol_error",
                    "arbitrage_free",
                    "violations",
                )
                if k in part
            }
    out["timing"] = result.get("timing")
    return out


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.post(
    "/calibrate-implied-forwards",
    summary="Implied forwards and dividend yields from listed option quotes",
    responses=_ERR_RESPONSES,
)
async def calibrate_implied_forwards(
    *,
    payload: CalibrateForwardsRequest,
    http_request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    md_client: MdClient = Depends(get_md_client),
    engine_client: EngineClient = Depends(get_engine_client),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> dict[str, Any]:
    trace = _start(http_request, ctx, settings, _PRODUCT_FORWARDS, payload)
    try:
        started = time.monotonic()
        market = await _build_market(
            payload, request=http_request, owner_uid=ctx.uid, md_client=md_client
        )
        _record_market(trace, market, started)
        dividend_curve_id = payload.dividend_curve_id or f"{market.underlying_id}_DIV_IMPLIED"
        request = _engine_request(
            "CalibrateImpliedForwardsRequest",
            market,
            {
                "sheet": market.sheet.sheet,
                "discounting_curve": market.discounting_curve_id,
                "dividend_curve_id": dividend_curve_id,
                "filter": payload.filter,
            },
        )
        result = await _call_engine(
            trace=trace,
            engine_client=engine_client,
            rpc=EngineRpc.CALIBRATE_IMPLIED_FORWARDS,
            root=request,
            summarize=_summarize_forwards,
        )
    except HTTPException as exc:
        record_error_stage(trace, exc)
        raise
    except Exception as exc:
        record_error_stage(trace, internal_error_for_trace(exc))
        raise
    return {
        "request_id": trace.request_id,
        "inputs": market.inputs(),
        "result": result,
        "dividend_curve": _dividend_curve_body(result, market, payload.currency),
    }


def _dividend_curve_body(
    result: dict[str, Any], market: _Market, currency: str
) -> dict[str, Any] | None:
    """The returned dividend curve as a ``POST /v1/curves`` body (value curve)."""

    spec = result.get("dividend_curve_spec")
    if not isinstance(spec, dict):
        return None
    return {
        "name": f"{spec.get('id')} {market.sheet.as_of.isoformat()}",
        "currency": currency,
        "day_counter": spec.get("day_counter"),
        "reference_date": spec.get("reference_date"),
        "points": spec.get("points", []),
        "body": {
            "bootstrap_trait": spec.get("bootstrap_trait"),
            "interpolator": spec.get("interpolator"),
            _PROVENANCE_KEY: {
                "kind": "implied_dividend_curve",
                "engine_version": ENGINE_VERSION,
                "discounting_curve": market.discounting_curve_id,
                "sheet": _sheet_summary(market.sheet),
                "calibrated_at": datetime.now(UTC).isoformat(timespec="seconds"),
            },
        },
    }


_RETURNED_SPECS: Final[tuple[tuple[str, str], ...]] = (
    ("vol_surface_spec", "grid"),
    ("vol_surface_spec_svi", "svi"),
    ("vol_surface_spec_ssvi", "ssvi"),
)


@router.post(
    "/calibrate-vol-surface",
    summary="Black vol surface (grid / SVI / eSSVI) from listed option quotes",
    responses=_ERR_RESPONSES,
)
async def calibrate_vol_surface(
    *,
    payload: CalibrateSurfaceRequest,
    http_request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    md_client: MdClient = Depends(get_md_client),
    engine_client: EngineClient = Depends(get_engine_client),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> dict[str, Any]:
    trace = _start(http_request, ctx, settings, _PRODUCT_SURFACE, payload)
    try:
        started = time.monotonic()
        market = await _build_market(
            payload, request=http_request, owner_uid=ctx.uid, md_client=md_client
        )
        _record_market(trace, market, started)
        vol_surface_id = payload.vol_surface_id or f"{market.underlying_id}_VOL"
        request = _engine_request(
            "CalibrateVolSurfaceRequest",
            market,
            {
                "sheet": market.sheet.sheet,
                "discounting_curve": market.discounting_curve_id,
                "method": payload.method,
                "weighting": payload.weighting,
                "vol_surface_id": vol_surface_id,
                "filter": payload.filter,
                "forwards": payload.forwards,
                "output_grid": payload.output_grid,
                "svi": payload.svi,
                "ssvi": payload.ssvi,
            },
        )
        result = await _call_engine(
            trace=trace,
            engine_client=engine_client,
            rpc=EngineRpc.CALIBRATE_VOL_SURFACE,
            root=request,
            summarize=_summarize_surface,
        )
    except HTTPException as exc:
        record_error_stage(trace, exc)
        raise
    except Exception as exc:
        record_error_stage(trace, internal_error_for_trace(exc))
        raise
    out: dict[str, Any] = {
        "request_id": trace.request_id,
        "inputs": market.inputs(),
        "result": result,
        "save": _save_bodies(result, market, payload),
    }
    if payload.deprecations:
        out["deprecations"] = list(payload.deprecations)
    return out


def _save_bodies(
    result: dict[str, Any], market: _Market, payload: CalibrateSurfaceRequest
) -> list[dict[str, Any]]:
    """One ``POST /v1/vol-surfaces`` body per returned spec: engine payload + provenance."""

    calibrated_at = datetime.now(UTC).isoformat(timespec="seconds")
    bodies: list[dict[str, Any]] = []
    for key, label in _RETURNED_SPECS:
        spec = result.get(key)
        if not isinstance(spec, dict) or spec.get("payload_type") not in _EQUITY_VOL_KINDS:
            continue
        provenance = {
            "kind": "calibrated_vol_surface",
            "method": result.get("method", payload.method),
            "weighting": result.get("weighting", payload.weighting),
            "spec": key,
            "engine_vol_surface_id": spec.get("id"),
            "engine_version": ENGINE_VERSION,
            "as_of_date": market.sheet.as_of.isoformat(),
            "underlying_id": market.underlying_id,
            "spot": market.sheet.spot["value"],
            "discounting_curve": market.discounting_curve_id,
            "forwards_source": result.get("forwards_source"),
            "arbitrage_free": result.get(
                {
                    "grid": "arbitrage_free",
                    "svi": "arbitrage_free_svi",
                    "ssvi": "arbitrage_free_ssvi",
                }[label]
            ),
            "sheet": _sheet_summary(market.sheet),
            "licensed": market.sheet.licensed,
            "calibrated_at": calibrated_at,
        }
        bodies.append(
            {
                "name": f"{market.underlying_id} {provenance['method']} {label} "
                f"{market.sheet.as_of.isoformat()}",
                "kind": spec["payload_type"],
                "payload": {**spec["payload"], _PROVENANCE_KEY: provenance},
            }
        )
    return bodies


async def _surface_spec(
    payload: ValidateSurfaceRequest, *, request: Request, owner_uid: str, as_of: date
) -> tuple[Any, str, dict[str, Any]]:
    """The surface under test as a ``VolSurfaceSpecT`` (+ its wire id and an echo)."""

    ref = payload.surface
    if ref.id is not None:
        sql = text(
            "SELECT id::text AS id, name, kind, payload FROM app.vol_surfaces "
            "WHERE id = :id AND owner_uid = :owner AND deleted_at IS NULL"
        )
        async with _ro_engine(request).connect() as conn:
            row = (
                (await conn.execute(sql, {"id": str(ref.id), "owner": owner_uid}))
                .mappings()
                .one_or_none()
            )
        if row is None:
            raise EquityVolSurfaceNotFoundError(
                reason=f"Vol surface {ref.id} not found.",
                details=[{"vol_surface_id": str(ref.id)}],
            )
        kind, name, body = str(row["kind"]), str(row["name"]), dict(row["payload"] or {})
        surface = ResolvedVolSurface(id=UUID(str(row["id"])), name=name, kind=kind, payload=body)
    else:
        assert ref.kind is not None
        assert ref.payload is not None
        kind, name, body = ref.kind, ref.name or "inline-equity-vol", dict(ref.payload)
        surface = ResolvedVolSurface(id=None, name=name, kind=kind, payload=body)
    if kind not in _EQUITY_VOL_KINDS:
        raise EquityVolSurfaceUnsupportedError(
            reason=f"Vol surface {name!r} is a {kind}; validation needs an equity Black vol "
            "(BlackVolSpec, SviVolSpec or SsviVolSpec).",
            details=[{"kind": kind}],
        )
    missing: list[str] = []
    try:
        spec = translate_vol_surface(
            surface, {}, default_reference_date=as_of.isoformat(), missing_quotes=missing
        )
    except TranslationError as exc:
        raise EquityVolInvalidRequestError(
            reason=f"Vol surface {name!r} does not translate: {exc}",
            details=getattr(exc, "details", None),
        ) from exc
    if missing:
        raise EquityVolInvalidRequestError(
            reason=f"Vol surface {name!r} references quotes; validation needs a resolved surface.",
            details=[{"quote_id": q} for q in missing[:50]],
        )
    echo = {
        "id": str(ref.id) if ref.id else None,
        "name": name,
        "kind": kind,
        "provenance": body.get(_PROVENANCE_KEY),
    }
    return spec, str(spec.id), echo


@router.post(
    "/validate-vol-surface",
    summary="Test an equity vol surface against option quotes (fit, arbitrage, Monte Carlo)",
    responses=_ERR_RESPONSES,
)
async def validate_vol_surface(
    *,
    payload: ValidateSurfaceRequest,
    http_request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    md_client: MdClient = Depends(get_md_client),
    engine_client: EngineClient = Depends(get_engine_client),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> dict[str, Any]:
    trace = _start(http_request, ctx, settings, _PRODUCT_VALIDATE, payload)
    try:
        started = time.monotonic()
        market = await _build_market(
            payload,
            request=http_request,
            owner_uid=ctx.uid,
            md_client=md_client,
            dividend_curve=payload.dividend_curve,
            dividend_curve_spec=payload.dividend_curve_spec,
        )
        spec, volatility_id, surface_echo = await _surface_spec(
            payload, request=http_request, owner_uid=ctx.uid, as_of=market.sheet.as_of
        )
        _record_market(trace, market, started)
        if market.pricing.volatility is None:
            market.pricing.volatility = VolatilityMarketDataT()
        market.pricing.volatility.volSurfaces = [
            *(market.pricing.volatility.volSurfaces or []),
            spec,
        ]
        request = _engine_request(
            "ValidateVolSurfaceRequest",
            market,
            {
                "volatility_id": volatility_id,
                "underlying_id": market.underlying_id,
                "discounting_curve": market.discounting_curve_id,
                "quotes": market.sheet.sheet,
                "filter": payload.filter,
                "forwards": payload.forwards,
                "checks": payload.checks,
                "simulation": payload.simulation,
                "bands": payload.bands,
            },
        )
        result = await _call_engine(
            trace=trace,
            engine_client=engine_client,
            rpc=EngineRpc.VALIDATE_VOL_SURFACE,
            root=request,
            summarize=_summarize_validation,
        )
    except HTTPException as exc:
        record_error_stage(trace, exc)
        raise
    except Exception as exc:
        record_error_stage(trace, internal_error_for_trace(exc))
        raise
    return {
        "request_id": trace.request_id,
        "inputs": {**market.inputs(), "surface": surface_echo},
        "result": result,
    }


__all__ = ["router"]
