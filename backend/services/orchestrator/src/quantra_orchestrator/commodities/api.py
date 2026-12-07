"""Commodity routes: ``POST /v1/commodity-curves/build`` and ``POST /v1/price/swap/commodity``.

``/v1/commodity-curves/build`` builds one commodity curve (stored by id or
inline) with the engine's ``BuildCommodityCurves`` and returns the built
contract (every live month priced) and the engine's report. Nothing is stored;
the call is traced (``GET /v1/traces/{request_id}``) but has no pricing-history
row.

``/v1/price/swap/commodity`` prices one commodity swap (stored by id or
inline): every commodity curve a futures leg uses is built first (one
``BuildCommodityCurves`` call), then the swap is priced on the built contracts
(``PriceCommoditySwap``). Pricing history + trace like every product; the trace
holds both engine calls.

Error codes: :mod:`quantra_orchestrator.commodities.errors`.
"""

from __future__ import annotations

import time
from typing import Any

import structlog
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_common.engine_client import EngineClient, EngineClientError, EngineRpc
from quantra_common.md_client import MdClient
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.commodities import engine_map, quotes, service, swap_pricing
from quantra_orchestrator.commodities import errors as cerr
from quantra_orchestrator.commodities.schemas import (
    BuildReportSummary,
    BuiltBase,
    BuiltSpot,
    CommodityContract,
    CommodityCurveBody,
    CommodityCurveBuildRequest,
    CommodityCurveBuildResponse,
    CommodityCurveReport,
    CommodityCurveUsed,
    CommoditySwapPriceRequest,
    CommoditySwapPriceResponse,
    CurveBuildUsed,
    DiscountCurveUsed,
    SpotPriceBody,
    SpotPriceUsed,
)
from quantra_orchestrator.data.engines import get_app_ro_engine
from quantra_orchestrator.engine import get_engine_client
from quantra_orchestrator.errors import internal_error_for_trace
from quantra_orchestrator.md import get_md_client
from quantra_orchestrator.portfolio.pinning import pricing_md_client, pricing_ro_engine
from quantra_orchestrator.pricing.history import record_pricing_call
from quantra_orchestrator.settings import OrchestratorSettings, get_orchestrator_settings
from quantra_orchestrator.tracing import (
    TraceRecorder,
    elapsed_ms,
    failure_envelope,
    record_engine_error,
    record_error_stage,
    record_history_write,
    record_input,
    record_load_entities,
    start_trace,
)

router = APIRouter(tags=["commodities"])
_log = structlog.get_logger(__name__)

_PRODUCT_BUILD = "commodity_curve_build"
_PRODUCT_SWAP = cerr.PRODUCT

_BUILD_ERRORS: dict[int | str, dict[str, str]] = {
    401: {"description": "Missing or invalid credentials."},
    404: {
        "description": (
            "commodity_curve_not_found | commodity_discount_curve_not_found | "
            "commodity_curve_build_not_found (the engine's 404: a discounting curve it "
            "does not know; details as for a refused build)."
        )
    },
    422: {
        "description": (
            "commodity_curve_build_refused (the engine refused the build: its sentence is "
            "the message; details[0] = {source: engine|parsed, reason, field, path, ...}) | "
            "commodity_quote_resolution_failed (a linked price has no value at the curve's "
            "as_of_date; details[] = {quote_id, as_of, field, path, commodity_curve, ...}) | "
            "commodity_invalid_request | commodity_currency_mismatch | "
            "commodity_curve_resolution_failed | pricing_as_of_mismatch."
        )
    },
    502: {"description": "Engine failure."},
    503: {"description": "Storage, MD client or engine client not configured."},
    504: {"description": "Engine timed out."},
}

_PRICE_ERRORS: dict[int | str, dict[str, str]] = {
    **_BUILD_ERRORS,
    404: {
        "description": (
            "commodity_swap_not_found | commodity_curve_not_found | "
            "commodity_spot_price_not_found | commodity_discount_curve_not_found | "
            "commodity_curve_build_not_found."
        )
    },
    422: {
        "description": (
            "commodity_invalid_request | commodity_currency_mismatch | "
            "commodity_curve_resolution_failed | pricing_as_of_mismatch | "
            "commodity_quote_resolution_failed (a linked price has no value) | "
            "commodity_curve_build_refused (a curve the swap uses cannot be built) | "
            "engine_invalid_request (the engine refused the swap; its text verbatim)."
        )
    },
}


def _rw_engine(request: Request) -> AsyncEngine | None:
    engine: AsyncEngine | None = getattr(request.app.state, "app_rw_engine", None)
    return engine


# ---------------------------------------------------------------------------
# POST /v1/commodity-curves/build
# ---------------------------------------------------------------------------


@router.post(
    "/v1/commodity-curves/build",
    response_model=CommodityCurveBuildResponse,
    response_model_exclude_none=True,
    summary="Build a commodity curve or a spot price from its quotes (nothing stored)",
    description=(
        "Body: exactly one of ``commodity_curve_id`` (a stored curve), ``commodity_curve`` "
        "(inline, same shape as the entity), ``commodity_spot_price_id`` (a stored spot "
        "price) or ``commodity_spot_price`` (inline), plus ``include_details``. The build "
        "runs at the entity's ``as_of_date``. Curve response: the contract with every live "
        "month priced (paste-ready for a swap) and the engine's report: ``status``, "
        "``rule``, ``unknowns``, ``equations``, ``rank``, ``max_repricing_difference``, "
        "``months[]`` (price + source; basis curves add ``base_price`` and ``basis``), "
        "``average_quotes[]`` (repriced, difference, status) and, with details, weights / "
        "constant / sensitivities / ``max_sensitivity``. A basis curve's base (stored by "
        "``basis.base_commodity_curve_id``, or inline in ``commodity_curves`` named by "
        "``basis.base_contract_id``) is built in the same engine call and returned in "
        "``bases[]``. Spot response: ``spot`` (every point priced) and the report with "
        "``points[]`` instead of ``months[]``. Linked prices (``quote_id``) are read from "
        "market data at the curve's ``as_of_date`` first; ``resolved_quotes[]`` gives "
        "each linked row's value, date and source."
    ),
    responses=_BUILD_ERRORS,
)
async def build_commodity_curve(
    *,
    payload: CommodityCurveBuildRequest,
    http_request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    ro_engine: AsyncEngine = Depends(get_app_ro_engine),
    md_client: MdClient = Depends(get_md_client),
    engine_client: EngineClient = Depends(get_engine_client),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> CommodityCurveBuildResponse:
    trace = start_trace(
        http_request,
        owner_uid=ctx.uid,
        rw_engine=_rw_engine(http_request),
        settings=settings,
        product=_PRODUCT_BUILD,
    )
    record_input(
        trace,
        product=_PRODUCT_BUILD,
        params={
            "commodity_curve_id": str(payload.commodity_curve_id)
            if payload.commodity_curve_id
            else None,
            "commodity_spot_price_id": str(payload.commodity_spot_price_id)
            if payload.commodity_spot_price_id
            else None,
            "inline": payload.commodity_curve is not None
            or payload.commodity_spot_price is not None,
            "inline_bases": len(payload.commodity_curves),
            "include_details": payload.include_details,
        },
    )
    try:
        if payload.commodity_spot_price_id is not None or payload.commodity_spot_price is not None:
            return await _build_spot(
                payload, trace, ctx, ro_engine, md_client, engine_client=engine_client
            )
        return await _build_curve(
            payload, trace, ctx, ro_engine, md_client, engine_client=engine_client
        )
    except HTTPException as exc:
        record_error_stage(trace, exc)
        raise
    except Exception as exc:
        record_error_stage(trace, internal_error_for_trace(exc))
        raise


async def _build_curve(
    payload: CommodityCurveBuildRequest,
    trace: TraceRecorder,
    ctx: AuthContext,
    ro_engine: AsyncEngine,
    md_client: MdClient,
    *,
    engine_client: EngineClient,
) -> CommodityCurveBuildResponse:
    started = time.monotonic()
    if payload.commodity_curve is not None:
        # An edited stored curve: the body is built, the id identifies it.
        loaded = service.LoadedCurve(
            body=payload.commodity_curve, entity_id=payload.commodity_curve_id
        )
    else:
        assert payload.commodity_curve_id is not None
        loaded = await service.load_commodity_curve(ro_engine, ctx.uid, payload.commodity_curve_id)
    curve = loaded.body
    inline_bases = {c.contract.id: c for c in payload.commodity_curves}
    curve_set = await service.with_bases(
        [loaded],
        inline=inline_bases,
        ro_engine=ro_engine,
        owner_uid=ctx.uid,
        as_of=curve.as_of_date,
        role="self",
    )
    rates = service.inline_rate_curves(payload.curves)
    discount_ids: dict[str, str] = {}
    for member in curve_set.curves:
        discount_ids.update(
            await service.average_quote_curves(
                member.body, rates, ro_engine=ro_engine, owner_uid=ctx.uid
            )
        )
    record_load_entities(
        trace,
        {
            "commodity_curve": curve.name,
            "commodity_curve_id": str(loaded.entity_id) if loaded.entity_id else None,
            "bases": [
                {"name": c.body.name, "id": str(c.entity_id) if c.entity_id else None}
                for c, role in zip(curve_set.curves, curve_set.roles, strict=True)
                if role == "base"
            ],
            "discount_curve_ids": sorted(discount_ids),
            "inline_curves": [c.engine_id for c in rates.all() if c.entity_id is None],
        },
        duration_ms=elapsed_ms(started),
    )
    linked = await quotes.resolve_curves(
        [c.body for c in curve_set.curves],
        entity_ids=[c.entity_id for c in curve_set.curves],
        md_client=md_client,
        trace=trace,
    )
    pricing = await service.translate_rate_curves(
        rates.all(), curve.as_of_date, md_client, overrides=payload.calendar_overrides
    )
    built = await service.build_curves(
        trace=trace,
        engine_client=engine_client,
        curves=[c.body for c in linked],
        entity_ids=[c.entity_id for c in curve_set.curves],
        discount_ids=discount_ids,
        pricing=pricing,
        include_details=payload.include_details,
        resolved=[c.resolved for c in linked],
        base_ids=curve_set.base_ids,
        roles=curve_set.roles,
    )
    self_index = curve_set.roles.index("self")
    first = built[self_index]
    bases = [
        BuiltBase(
            commodity_curve_id=c.entity_id,
            name=c.body.name,
            contract_id=c.body.contract.id,
            currency=c.body.currency,
            unit=c.body.unit,
            contract=CommodityContract.model_validate(b.get("contract")),
            report=CommodityCurveReport.model_validate(b.get("report")),
            resolved_quotes=r.resolved,
        )
        for c, b, r, role in zip(curve_set.curves, built, linked, curve_set.roles, strict=True)
        if role == "base"
    ]
    bases.reverse()  # nearest base first
    return CommodityCurveBuildResponse(
        request_id=trace.request_id,
        commodity_curve_id=loaded.entity_id,
        name=curve.name,
        currency=curve.currency,
        unit=curve.unit,
        as_of_date=curve.as_of_date,
        contract=CommodityContract.model_validate(first.get("contract")),
        report=CommodityCurveReport.model_validate(first.get("report")),
        bases=bases,
        resolved_quotes=linked[self_index].resolved,
    )


async def _build_spot(
    payload: CommodityCurveBuildRequest,
    trace: TraceRecorder,
    ctx: AuthContext,
    ro_engine: AsyncEngine,
    md_client: MdClient,
    *,
    engine_client: EngineClient,
) -> CommodityCurveBuildResponse:
    started = time.monotonic()
    if payload.commodity_spot_price is not None:
        spot = service.LoadedSpot(
            body=payload.commodity_spot_price, entity_id=payload.commodity_spot_price_id
        )
    else:
        assert payload.commodity_spot_price_id is not None
        spot = await service.load_spot_price(ro_engine, ctx.uid, payload.commodity_spot_price_id)
    body = spot.body
    spot_set = await service.with_spot_bases(
        [spot],
        inline={s.name: s for s in payload.commodity_spot_prices},
        ro_engine=ro_engine,
        owner_uid=ctx.uid,
        as_of=body.as_of_date,
        role="self",
    )
    rates = service.inline_rate_curves(payload.curves)
    discount_ids: dict[str, str] = {}
    for member in spot_set.spots:
        discount_ids.update(
            await service.average_quote_curves(
                member.body, rates, ro_engine=ro_engine, owner_uid=ctx.uid
            )
        )
    record_load_entities(
        trace,
        {
            "commodity_spot_price": body.name,
            "commodity_spot_price_id": str(spot.entity_id) if spot.entity_id else None,
            "bases": [
                {"name": s.body.name, "id": str(s.entity_id) if s.entity_id else None}
                for s, role in zip(spot_set.spots, spot_set.roles, strict=True)
                if role == "base"
            ],
            "discount_curve_ids": sorted(discount_ids),
            "inline_curves": [c.engine_id for c in rates.all() if c.entity_id is None],
        },
        duration_ms=elapsed_ms(started),
    )
    pricing = await service.translate_rate_curves(
        rates.all(), body.as_of_date, md_client, overrides=payload.calendar_overrides
    )
    built = await service.build_curves(
        trace=trace,
        engine_client=engine_client,
        curves=[s.body for s in spot_set.spots],
        entity_ids=[s.entity_id for s in spot_set.spots],
        discount_ids=discount_ids,
        pricing=pricing,
        include_details=payload.include_details,
        roles=spot_set.roles,
        spot_base_ids=spot_set.base_ids,
    )
    self_index = spot_set.roles.index("self")
    first = built[self_index]
    bases = [
        BuiltBase(
            commodity_spot_price_id=s.entity_id,
            name=s.body.name,
            currency=s.body.currency,
            unit=s.body.unit,
            spot=BuiltSpot.model_validate(b.get("spot")),
            report=CommodityCurveReport.model_validate(b.get("report")),
        )
        for s, b, role in zip(spot_set.spots, built, spot_set.roles, strict=True)
        if role == "base"
    ]
    bases.reverse()  # nearest base first
    return CommodityCurveBuildResponse(
        request_id=trace.request_id,
        commodity_spot_price_id=spot.entity_id,
        name=body.name,
        currency=body.currency,
        unit=body.unit,
        as_of_date=body.as_of_date,
        spot=BuiltSpot.model_validate(first.get("spot")),
        report=CommodityCurveReport.model_validate(first.get("report")),
        bases=bases,
    )


# ---------------------------------------------------------------------------
# POST /v1/price/swap/commodity
# ---------------------------------------------------------------------------


@router.post(
    "/v1/price/swap/commodity",
    response_model=CommoditySwapPriceResponse,
    response_model_exclude_none=True,
    summary="Price a commodity swap (saved by id or inline)",
    description=(
        "Body: ``commodity_swap_id`` or ``commodity_swap`` (two legs), ``as_of``, the inline "
        "market an inline swap names (``commodity_curves``, ``spot_prices``, ``curves``), "
        "``include_flows``, ``include_observations``, ``include_build_details``. Every "
        "commodity curve a futures leg uses is built from its quotes first, then the swap "
        "is priced. Curves and spot prices price only at their own ``as_of_date``. "
        "Response: ``result`` (npv, fair_fixed_price / fair_spread, legs with flows and "
        "observations, deltas per input price) and the curves / spot prices / discount "
        "curves used, each curve with its build report summary and ``resolved_quotes[]`` "
        "(the linked prices read from market data)."
    ),
    responses=_PRICE_ERRORS,
)
async def price_commodity_swap(
    *,
    payload: CommoditySwapPriceRequest,
    http_request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    ro_engine: AsyncEngine = Depends(pricing_ro_engine),
    md_client: MdClient = Depends(pricing_md_client),
    engine_client: EngineClient = Depends(get_engine_client),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> CommoditySwapPriceResponse:
    started_ms = time.monotonic()
    rw_engine = _rw_engine(http_request)
    request_payload = payload.model_dump(mode="json")
    trace = start_trace(
        http_request,
        owner_uid=ctx.uid,
        rw_engine=rw_engine,
        settings=settings,
        product=_PRODUCT_SWAP,
    )
    _record_swap_input(trace, payload)
    try:
        stage_started = time.monotonic()
        if payload.commodity_swap_id is not None:
            trade = await service.load_swap(ro_engine, ctx.uid, payload.commodity_swap_id)
        else:
            assert payload.commodity_swap is not None
            trade = payload.commodity_swap
        prepared = await swap_pricing.prepare_swap_market(
            trade,
            as_of=payload.as_of,
            owner_uid=ctx.uid,
            ro_engine=ro_engine,
            md_client=md_client,
            inline_curves=payload.commodity_curves,
            inline_spots=payload.spot_prices,
            inline_rates=payload.curves,
            calendar_overrides=payload.calendar_overrides,
            commodity_swap_id=payload.commodity_swap_id,
            trace=trace,
            stage_started=stage_started,
        )
        market, curve_set, spot_set = prepared.market, prepared.curve_set, prepared.spot_set
        built_keys, finished_spots = prepared.built_keys, prepared.finished_spots
        linked, entries = prepared.linked, prepared.entries
        root = swap_pricing.swaps_root(
            prepared,
            [trade],
            include_flows=payload.include_flows,
            include_observations=payload.include_observations,
        )
        try:
            result_json: dict[str, Any] = await service.call_engine(
                trace=trace,
                engine_client=engine_client,
                rpc=EngineRpc.PRICE_COMMODITY_SWAP,
                root=root,
                summarize=service.summarize_swap,
                decoder=engine_map.decode_swap_response,
            )
        except (EngineClientError, NotImplementedError, OSError, ValueError) as exc:
            record_engine_error(trace, exc)
            raise service.map_swap_error(
                exc, entries=entries, trade=trade, market=market, finished_spots=finished_spots
            ) from exc
        summaries = list(result_json.get(engine_map.CURVE_BUILDS_KEY) or [])
        result = swap_pricing.swap_result(result_json, prepared)
    except Exception as exc:
        envelope = exc if isinstance(exc, HTTPException) else internal_error_for_trace(exc)
        record_error_stage(trace, envelope)
        history_id = await record_pricing_call(
            rw_engine=rw_engine,
            owner_uid=ctx.uid,
            product_kind=_PRODUCT_SWAP,
            product_id=payload.commodity_swap_id,
            as_of=payload.as_of,
            request_payload=request_payload,
            response_payload=failure_envelope(envelope),
        )
        record_history_write(trace, history_id, outcome="failure_row")
        raise

    builds_used = [
        _build_used(e, s) for e, s in zip(entries, _align(summaries, len(entries)), strict=True)
    ]
    report_of = {(e.kind, e.engine_id): b for e, b in zip(entries, builds_used, strict=True)}
    curves_used = [
        CommodityCurveUsed(
            commodity_curve_id=c.entity_id,
            name=c.body.name,
            contract_id=c.body.contract.id,
            currency=c.body.currency,
            unit=c.body.unit,
            role="base" if role == "base" else "leg",
            base_contract_id=_base_contract_id(c.body, curve_set),
            report=_report_summary(report_of.get(("commodity_curve", c.body.contract.id)), c.body),
            resolved_quotes=r.resolved,
        )
        for c, r, role in zip(curve_set.curves, linked, curve_set.roles, strict=True)
    ]
    spots_used = []
    for s, role in zip(spot_set.spots, spot_set.roles, strict=True):
        base_name = None
        if s.body.basis is not None:
            base_name = (
                spot_set.base_ids.get(str(s.body.basis.base_commodity_spot_price_id))
                if s.body.basis.base_commodity_spot_price_id is not None
                else s.body.basis.base_spot_id
            )
        spots_used.append(
            SpotPriceUsed(
                spot_price_id=s.entity_id,
                name=s.body.name,
                currency=s.body.currency,
                unit=s.body.unit,
                role="base" if role == "base" else "leg",
                base_spot_price_name=base_name,
                report=_report_summary(report_of.get(("spot_price", s.body.name)), s.body)
                if spot_set.key_of(s) in built_keys
                else None,
            )
        )
    response = CommoditySwapPriceResponse(
        pricing_history_id=None,
        request_id=trace.request_id,
        as_of=payload.as_of,
        result=result,
        commodity_curves=curves_used,
        spot_prices=spots_used,
        discount_curves=[
            DiscountCurveUsed(
                curve_id=r.entity_id, name=r.name, engine_id=r.engine_id, currency=r.currency
            )
            for r in market.rates.all()
        ],
        curve_builds=builds_used,
    )
    history_id = await record_pricing_call(
        rw_engine=rw_engine,
        owner_uid=ctx.uid,
        product_kind=_PRODUCT_SWAP,
        product_id=payload.commodity_swap_id,
        as_of=payload.as_of,
        request_payload=request_payload,
        response_payload=response.model_dump(mode="json", exclude_none=True),
    )
    record_history_write(trace, history_id, outcome="success_row")
    response.pricing_history_id = str(history_id) if history_id is not None else None
    _log.info(
        "orchestrator.pricing.commodity_swap.success",
        uid=ctx.uid,
        commodity_swap_id=str(payload.commodity_swap_id) if payload.commodity_swap_id else None,
        as_of=payload.as_of.isoformat(),
        npv=result.npv,
        curves_built=len(curve_set.curves),
        spots_built=len(built_keys),
        duration_ms=round((time.monotonic() - started_ms) * 1000.0, 3),
    )
    return response


def _align(summaries: list[Any], n: int) -> list[dict[str, Any]]:
    """The engine's ``curve_builds`` summaries, one per entry (request order)."""

    out = [s if isinstance(s, dict) else {} for s in summaries[:n]]
    out.extend({} for _ in range(n - len(out)))
    return out


def _build_used(entry: service.BuildEntry, summary: dict[str, Any]) -> CurveBuildUsed:
    return CurveBuildUsed(
        id=str(summary.get("id") or entry.engine_id),
        kind="spot_price" if entry.kind == "spot_price" else "commodity_curve",
        name=entry.body.name,
        commodity_curve_id=entry.entity_id if entry.kind == "commodity_curve" else None,
        commodity_spot_price_id=entry.entity_id if entry.kind == "spot_price" else None,
        role="base" if entry.role == "base" else "leg",
        status=str(summary.get("status") or "Unknown"),
        max_repricing_difference=float(summary.get("max_repricing_difference") or 0.0),
        max_sensitivity=summary.get("max_sensitivity"),
    )


def _report_summary(
    built: CurveBuildUsed | None, body: CommodityCurveBody | SpotPriceBody
) -> BuildReportSummary:
    """The build summary of an entry built in the pricing call (+ the rule it was sent)."""

    if built is None:
        return BuildReportSummary(status="Unknown", max_repricing_difference=0.0, rule=body.rule)
    return BuildReportSummary(
        status=built.status,
        rule=body.rule,
        max_repricing_difference=built.max_repricing_difference,
        max_sensitivity=built.max_sensitivity,
    )


def _base_contract_id(body: CommodityCurveBody, curve_set: service.CurveSet) -> str | None:
    basis = body.basis
    if basis is None:
        return None
    if basis.base_commodity_curve_id is not None:
        return curve_set.base_ids.get(str(basis.base_commodity_curve_id))
    return basis.base_contract_id


def _record_swap_input(trace: TraceRecorder, payload: CommoditySwapPriceRequest) -> None:
    params: dict[str, Any] = {
        "commodity_swap_id": str(payload.commodity_swap_id) if payload.commodity_swap_id else None,
        "as_of": payload.as_of.isoformat(),
        "inline_swap": payload.commodity_swap is not None,
        "inline_commodity_curves": len(payload.commodity_curves),
        "inline_spot_prices": len(payload.spot_prices),
        "inline_curves": len(payload.curves),
        "include_flows": payload.include_flows,
        "include_observations": payload.include_observations,
    }
    if payload.commodity_swap is not None:
        for label, leg in (
            ("leg1", payload.commodity_swap.leg1),
            ("leg2", payload.commodity_swap.leg2),
        ):
            params[label] = {"pay_receive": leg.pay_receive, "price_type": leg.price_type}
    record_input(trace, product=_PRODUCT_SWAP, params=params)


__all__ = ["router"]
