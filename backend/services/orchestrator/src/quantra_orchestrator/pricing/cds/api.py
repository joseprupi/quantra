"""``POST /v1/price/cds`` — the CDS pricing endpoint.

First per-product endpoint to exercise the credit_curves entity.
Follows the same end-to-end vertical the swap_ir / swaption / bonds
routes established:

1. Auth (``Depends(get_auth_context)``) — unauthenticated path on
   failure.
2. Assemble (``app_ro``) — load CDS / discount curve / credit curve /
   snapshot from up to four ``app.*`` tables. Two distinct entity
   families are walked here: ``app.curves`` (rates / discount) and
   ``app.credit_curves`` (credit). the credit curve
   carries its own hazard inputs and is NOT MD-resolved.
3. MD resolve — substitute every quote ID for its resolved value
   on the **discount curve only** (snapshot pin first, live MD
   second). Server-side.
4. Fan out via the concurrency seam
   (``execute(policy, engine, [trade], price_batch=price_cds_batch,
   shared_inputs={...})``). One trade today; the path through
   ``execute`` is wired so a portfolio endpoint is a one-line
   change. ``shared_inputs`` carries ``as_of``, the one key the
   CDS wire builder reads.
5. Decode + respond with the typed :class:`CdsPriceResponse`.

Failure surfaces:

* Auth: 401 ``unauthenticated``.
* DB engine missing: 503 ``storage_unavailable`` (data layer 503).
* MD client missing: 503 ``md_client_unavailable``.
* Engine client missing: 503 ``engine_client_unavailable``.
* Saved CDS not visible: 404 ``cds_not_found``.
* Discount curve not visible: 404 ``cds_discount_curve_not_found``.
* Credit curve not visible: 404 ``cds_credit_curve_not_found``.
* Snapshot not visible: 404 ``cds_snapshot_not_found``.
* Discount-curve resolution: 422 ``cds_curve_resolution_failed``.
* Credit-curve resolution: 422 ``cds_credit_curve_resolution_failed``
  (distinct from the rates-side code
  because the entity families are distinct).
* Quote resolution: 422 ``cds_quote_resolution_failed`` /
  502 ``md_unreachable`` / 502 ``md_upstream_error``.
* Engine: 502 ``engine_unavailable`` / 502 ``engine_unreachable`` /
  504 ``engine_timeout`` / 422 ``engine_invalid_request`` /
  502 ``engine_upstream_error``. The engine-failure surface
  carries the assembled-request shape in the envelope
  ``details`` so operators can verify the orchestrator completed
  every preceding stage before the engine returned.
"""

from __future__ import annotations

import time
from typing import Any

import structlog
from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_common.engine_client import (
    CapturingEngineClient,
    EngineClient,
)
from quantra_common.md_client import MdClient
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.engine import (
    get_engine_client,
    map_engine_client_error,
)
from quantra_orchestrator.errors import internal_error_for_trace
from quantra_orchestrator.portfolio.pinning import pricing_md_client, pricing_ro_engine
from quantra_orchestrator.pricing._translator import (
    CurveRole,
    ResolvedMarketData,
    resolved_curve_id,
)
from quantra_orchestrator.pricing.cds.assembler import (
    CdsAssemblerOutput,
    assemble,
)
from quantra_orchestrator.pricing.cds.engine_io import (
    decode_cds_request_wire,
    price_cds_batch,
)
from quantra_orchestrator.pricing.cds.md_resolution import collect_quote_ids
from quantra_orchestrator.pricing.cds.md_resolution import resolve as md_resolve
from quantra_orchestrator.pricing.cds.models import (
    AssembledCdsRequest,
    CdsPriceRequest,
    CdsPriceResponse,
    CdsResult,
    ResolvedQuoteValue,
)
from quantra_orchestrator.pricing.concurrency import (
    EngineBatch,
    execute,
    resolve_policy,
)
from quantra_orchestrator.pricing.history import record_pricing_call
from quantra_orchestrator.settings import (
    OrchestratorSettings,
    get_orchestrator_settings,
)
from quantra_orchestrator.tracing import (
    TraceRecorder,
    elapsed_ms,
    failure_envelope,
    record_engine_error,
    record_engine_request_wire,
    record_engine_response,
    record_error_stage,
    record_history_write,
    record_input,
    record_load_entities,
    record_md_resolve,
    start_trace,
)

_PRODUCT_KIND: str = "cds"


def _get_app_rw_engine_optional(request: Request) -> AsyncEngine | None:
    engine: AsyncEngine | None = getattr(request.app.state, "app_rw_engine", None)
    return engine


router = APIRouter(prefix="/v1/price", tags=["pricing:cds"])

_log = structlog.get_logger(__name__)

_COMMON_RESPONSES: dict[int | str, dict[str, Any]] = {
    401: {"description": "Missing or invalid credentials."},
    422: {
        "description": ("Curve, credit-curve, quote, or shape resolution failed (see ``code``).")
    },
    502: {"description": ("Engine or MD service unreachable / returned an error.")},
    503: {"description": ("Persistent storage, MD client, or engine client not configured.")},
    504: {"description": "Engine timed out."},
}


@router.post(
    "/cds",
    status_code=status.HTTP_200_OK,
    response_model=CdsPriceResponse,
    summary="Price one CDS (saved by id or inline).",
    description=(
        'Accepts either ``{"cds_id": "...", "as_of": "..."}`` to '
        'price a saved ``app.cds`` row or an inline ``{"cds": {...}, '
        '"curves": [...], "credit_curve": {...} | '
        '"credit_curve_id": "...", "as_of": "..."}`` payload. '
        "The orchestrator resolves the referenced discount curve + "
        "credit curve and every discount-side quote ID server-side "
        "and forwards a fully self-contained request to the pricing "
        "engine. Credit curves carry their own inline hazard inputs "
        "and do not consult the market-data service."
    ),
    responses={
        **_COMMON_RESPONSES,
        404: {
            "description": (
                "``cds_id`` / referenced ``credit_curve_id`` / "
                "``discount_curve_id`` / ``snapshot_id`` not visible "
                "to the caller."
            )
        },
    },
)
async def price_cds(
    *,
    payload: CdsPriceRequest,
    http_request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    ro_engine: AsyncEngine = Depends(pricing_ro_engine),
    rw_engine: AsyncEngine | None = Depends(_get_app_rw_engine_optional),
    md_client: MdClient = Depends(pricing_md_client),
    engine: EngineClient = Depends(get_engine_client),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> CdsPriceResponse:
    """End-to-end CDS pricing route. See module docstring for failures."""

    started_ms = time.monotonic()
    request_payload = payload.model_dump(mode="json")

    # in-app pricing trace (best-effort, off the hot path).
    trace = start_trace(
        http_request,
        owner_uid=ctx.uid,
        rw_engine=rw_engine,
        settings=settings,
        product=_PRODUCT_KIND,
    )
    record_input(
        trace,
        product=_PRODUCT_KIND,
        params={
            "cds_id": str(payload.cds_id) if payload.cds_id is not None else None,
            "as_of": payload.as_of.isoformat(),
            "snapshot_id": (str(payload.snapshot_id) if payload.snapshot_id is not None else None),
            "inline_cds": payload.cds is not None,
            "inline_curve_count": len(payload.curves) if payload.curves else 0,
        },
    )

    try:
        stage_started = time.monotonic()
        assembled = await assemble(request=payload, owner_uid=ctx.uid, ro_engine=ro_engine)
        record_load_entities(
            trace,
            {
                "discount_curve_id": (
                    str(assembled.discount_curve_id)
                    if assembled.discount_curve_id is not None
                    else None
                ),
                "discount_curve_name": assembled.discount_curve.name,
                "credit_curve_id": (
                    str(assembled.credit_curve_id)
                    if assembled.credit_curve_id is not None
                    else None
                ),
                "snapshot": (
                    {"id": str(assembled.snapshot.id), "name": assembled.snapshot.name}
                    if assembled.snapshot is not None
                    else None
                ),
            },
            duration_ms=elapsed_ms(stage_started),
        )

        stage_started = time.monotonic()
        resolved_quotes = await md_resolve(
            curves=[assembled.discount_curve],
            as_of=payload.as_of,
            snapshot=assembled.snapshot,
            md_client=md_client,
            snapshot_version=(assembled.snapshot.version_etag if assembled.snapshot else None),
        )
        record_md_resolve(
            trace,
            requested_canonical_ids=collect_quote_ids([assembled.discount_curve]),
            resolved_quotes=resolved_quotes,
            duration_ms=elapsed_ms(stage_started),
        )

        assembled_request = _build_assembled_request(
            request=payload, assembled=assembled, resolved_quotes=resolved_quotes
        )

        # faithful request assembled from the resolved
        # discount curve + quotes + credit curve, captured at route scope and
        # passed into ``price_cds_batch`` by the ``price_batch`` lambda's
        # closure. The discount curve is tagged with its role so the
        # per-trade ``discountingCurve`` ref honours the resolved entity id; the
        # credit curve carries its inline hazard inputs (never MD-resolved)
        # so the engine bootstraps the caller's term structure, not the
        # canonical 2 % / 40 % fixture (the hot path).
        resolved_market_data = ResolvedMarketData(
            as_of=payload.as_of.isoformat(),
            curves=(assembled.discount_curve,),
            quotes=tuple(resolved_quotes),
            curve_roles={CurveRole.DISCOUNT: resolved_curve_id(assembled.discount_curve)},
            credit_curve=assembled.credit_curve,
        )

        policy_cls = resolve_policy(settings.concurrency_policy_cds)
        # ``as_of`` is the one shared input the CDS wire builder reads
        # (it anchors the protection-leg schedule date).
        shared_inputs: dict[str, Any] = {
            "as_of": payload.as_of.isoformat(),
        }

        # wrap the engine so the EXACT FlatBuffers bytes handed to the
        # gRPC channel are captured at the send boundary; the route reads them
        # back after the call to record the ``engine_request`` wire view.
        capturing_engine = CapturingEngineClient(engine)

        engine_started = time.monotonic()
        try:
            results = await execute(
                policy_cls(),
                capturing_engine,
                trades=[assembled.trade],
                price_batch=lambda eng, batch: price_cds_batch(
                    eng, _coerce_batch(batch), resolved=resolved_market_data
                ),
                shared_inputs=shared_inputs,
                max_concurrency=settings.pricing_max_concurrency,
            )
        except HTTPException:
            # Pre-send failure — no bytes on the wire → sent: false.
            _record_engine_request_stage(trace, assembled_request, capturing_engine)
            raise
        except Exception as exc:
            # Any engine-side failure (transport, NotImplementedError, decode
            # errors, ...) gets the same structured surface, so the caller
            # never sees the orchestrator's generic 500 handler when the
            # engine round-trip is the failing link.
            _record_engine_request_stage(trace, assembled_request, capturing_engine)
            raise _on_engine_failure(
                trace,
                exc,
                engine_started,
                assembled_request,
                ctx,
                payload=payload,
                assembled=assembled,
                started_ms=started_ms,
            ) from exc

        # success path: record the engine_request stage (exact wire bytes
        # + decoded view + assembled-inputs superset) before engine_response.
        _record_engine_request_stage(trace, assembled_request, capturing_engine)

        if not results:
            msg = "engine returned no results for one-trade batch"
            mapped = map_engine_client_error(RuntimeError(msg))
            _attach_assembled_details(mapped, assembled_request)
            raise mapped
    except Exception as exc:
        # Non-HTTP exceptions get the 500 envelope the catch-all handler
        # answers with, so the trace and the history row record them too.
        envelope = exc if isinstance(exc, HTTPException) else internal_error_for_trace(exc)
        record_error_stage(trace, envelope)
        history_id = await record_pricing_call(
            rw_engine=rw_engine,
            owner_uid=ctx.uid,
            product_kind=_PRODUCT_KIND,
            product_id=payload.cds_id,
            as_of=payload.as_of,
            request_payload=request_payload,
            response_payload=failure_envelope(envelope),
        )
        record_history_write(trace, history_id, outcome="failure_row")
        raise

    duration_ms = (time.monotonic() - started_ms) * 1000.0
    _log.info(
        "orchestrator.pricing.cds.success",
        uid=ctx.uid,
        cds_id=str(payload.cds_id) if payload.cds_id is not None else None,
        credit_curve_id=(
            str(assembled.credit_curve_id) if assembled.credit_curve_id is not None else None
        ),
        discount_curve_id=(
            str(assembled.discount_curve_id) if assembled.discount_curve_id is not None else None
        ),
        as_of=payload.as_of.isoformat(),
        snapshot_id=(str(payload.snapshot_id) if payload.snapshot_id is not None else None),
        resolved_quote_count=len(resolved_quotes),
        duration_ms=round(duration_ms, 3),
    )

    result = results[0]
    record_engine_response(
        trace, result.model_dump(mode="json"), duration_ms=elapsed_ms(engine_started)
    )
    history_id = await record_pricing_call(
        rw_engine=rw_engine,
        owner_uid=ctx.uid,
        product_kind=_PRODUCT_KIND,
        product_id=payload.cds_id,
        as_of=payload.as_of,
        request_payload=request_payload,
        response_payload=result.model_dump(mode="json"),
    )
    record_history_write(trace, history_id, outcome="success_row")

    return CdsPriceResponse(
        pricing_history_id=str(history_id) if history_id is not None else None,
        assembled_request=assembled_request,
        result=result,
    )


def _record_engine_request_stage(
    trace: TraceRecorder,
    assembled_request: AssembledCdsRequest,
    capturing_engine: CapturingEngineClient,
) -> None:
    """Emit the ``engine_request`` stage with both views (assembled + wire).

    Reads the exact transmitted bytes off the :class:`CapturingEngineClient`
    and decodes them with :func:`decode_cds_request_wire`. Delegates to the
    shared :func:`record_engine_request_wire` for the gate + ``sent: false``
    pre-send handling.
    """

    record_engine_request_wire(
        trace,
        assembled_request=assembled_request.model_dump(mode="json"),
        capturing_engine=capturing_engine,
        decode=decode_cds_request_wire,
    )


def _coerce_batch(batch: object) -> EngineBatch[Any]:
    """Cast the runner-supplied batch into the typed shape the batch translator wants."""

    if not isinstance(batch, EngineBatch):
        msg = f"cds.price_batch received a non-EngineBatch: {type(batch).__name__}"
        raise TypeError(msg)
    return batch


def _build_assembled_request(
    *,
    request: CdsPriceRequest,
    assembled: CdsAssemblerOutput,
    resolved_quotes: list[ResolvedQuoteValue],
) -> AssembledCdsRequest:
    return AssembledCdsRequest(
        as_of=request.as_of,
        snapshot_id=request.snapshot_id,
        credit_curve_id=assembled.credit_curve_id,
        discount_curve_id=assembled.discount_curve_id,
        trade=assembled.trade,
        discount_curve=assembled.discount_curve,
        credit_curve=assembled.credit_curve,
        resolved_quotes=resolved_quotes,
    )


def _attach_assembled_details(exc: HTTPException, assembled_request: AssembledCdsRequest) -> None:
    """Stash the assembled CDS request on the HTTPException for error ``details``.

    Mirrors the swap_ir / bonds pattern. The global handler
    reads ``getattr(exc, 'details', None)`` and forwards it into the
    envelope. Appends rather than replaces so any pre-populated
    details (none today) are preserved.
    """

    detail_entry: dict[str, Any] = {"assembled_request": assembled_request.model_dump(mode="json")}
    existing = getattr(exc, "details", None)
    if isinstance(existing, list):
        exc.details = [*existing, detail_entry]  # type: ignore[attr-defined]
    else:
        exc.details = [detail_entry]  # type: ignore[attr-defined]


def _on_engine_failure(
    trace: TraceRecorder,
    exc: Exception,
    engine_started: float,
    assembled_request: AssembledCdsRequest,
    ctx: AuthContext,
    *,
    payload: CdsPriceRequest,
    assembled: CdsAssemblerOutput,
    started_ms: float,
) -> HTTPException:
    """Record + map + log one engine-side failure; return the mapped error."""

    record_engine_error(trace, exc, duration_ms=elapsed_ms(engine_started))
    mapped = map_engine_client_error(exc)
    _attach_assembled_details(mapped, assembled_request)
    _log_failure(ctx=ctx, payload=payload, assembled=assembled, started_ms=started_ms, exc=exc)
    return mapped


def _log_failure(
    *,
    ctx: AuthContext,
    payload: CdsPriceRequest,
    assembled: CdsAssemblerOutput,
    started_ms: float,
    exc: BaseException,
) -> None:
    duration_ms = (time.monotonic() - started_ms) * 1000.0
    _log.warning(
        "orchestrator.pricing.cds.failure",
        uid=ctx.uid,
        cds_id=str(payload.cds_id) if payload.cds_id is not None else None,
        credit_curve_id=(
            str(assembled.credit_curve_id) if assembled.credit_curve_id is not None else None
        ),
        discount_curve_id=(
            str(assembled.discount_curve_id) if assembled.discount_curve_id is not None else None
        ),
        as_of=payload.as_of.isoformat(),
        snapshot_id=(str(payload.snapshot_id) if payload.snapshot_id is not None else None),
        duration_ms=round(duration_ms, 3),
        exc_type=type(exc).__name__,
    )


__all__ = [
    "CdsPriceRequest",
    "CdsPriceResponse",
    "CdsResult",
    "router",
]
