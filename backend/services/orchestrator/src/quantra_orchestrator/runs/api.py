"""``/v1/runs``: valuation runs of a book on a frozen market snapshot.

A run is created ``queued`` here and executed by a runner process
(``python -m quantra_orchestrator.runner``); this module only reads and
writes rows. See ``docs/portfolio.md`` ("Runs").
"""

from __future__ import annotations

import csv
import io
import json
import math
from collections.abc import AsyncIterator
from datetime import UTC, date, datetime
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query, status
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_orchestrator.api.version import ENGINE_VERSION, ORCHESTRATOR_VERSION
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import get_app_ro_engine, get_app_rw_engine
from quantra_orchestrator.data.routers import _bad_input
from quantra_orchestrator.data.schemas import CountedPageMeta, PageMeta
from quantra_orchestrator.portfolio import coverage as coverage_mod
from quantra_orchestrator.portfolio.kinds import ProductKind
from quantra_orchestrator.runs import causes, store
from quantra_orchestrator.runs import sensitivity as sens
from quantra_orchestrator.runs.errors import (
    RunKindNotRerunnableError,
    SensitivityInvalidError,
    SensitivityTooManyScenariosError,
    SnapshotIncompleteError,
)
from quantra_orchestrator.runs.schemas import (
    MAX_CAUSES,
    BookValueRequest,
    ErrorBucket,
    ResultStatus,
    ResultTotals,
    RunConfig,
    RunCreate,
    RunPage,
    RunResponse,
    RunResult,
    RunResultPage,
    RunStatus,
    RunSummary,
    SensitivityConfig,
    SensitivityPreview,
    SensitivityPreviewCurve,
    SensitivityPreviewRequest,
    SummaryBucket,
)
from quantra_orchestrator.schemas import error_responses
from quantra_orchestrator.settings import OrchestratorSettings, get_orchestrator_settings

router = APIRouter(
    prefix="/v1/runs",
    tags=["portfolio", "runs"],
    responses=error_responses(401, 422, 503),
)
book_value_router = APIRouter(prefix="/v1/books", tags=["portfolio", "runs"])


def _response(row: dict[str, Any]) -> RunResponse:
    data = dict(row)
    timing = dict(data.get("timing") or {})
    timing.setdefault("queued_at", data.get("created_at"))
    data["timing"] = timing
    spec = data.get("sensitivity")
    data["sensitivity"] = spec.get("config") if isinstance(spec, dict) else None
    warnings = data.pop("market_snapshot_warnings", None)
    data["snapshot_warnings"] = [
        w
        for w in (warnings if isinstance(warnings, list) else [])
        if isinstance(w, dict) and w.get("code") == "snapshot_item_after_as_of"
    ]
    return RunResponse.model_validate(data)


async def _plan_sensitivity(
    *,
    ro: AsyncEngine,
    settings: OrchestratorSettings,
    snapshot_id: str,
    req: coverage_mod.Requirements | None,
    spec: SensitivityConfig,
) -> dict[str, Any]:
    """The bump and the scenarios of a sensitivity run (stored on the run)."""

    bump = float(spec.bump_bp)
    if not math.isfinite(bump) or bump == 0.0 or abs(bump) > sens.MAX_BUMP_BP:
        raise SensitivityInvalidError(
            f"sensitivity.bump_bp must be a non-zero number of at most {sens.MAX_BUMP_BP:g} "
            f"in absolute value; got {spec.bump_bp}.",
            "sensitivity.bump_bp",
        )
    used = sorted({obj for (kind, obj) in (req.objects if req else {}) if kind == "curve"})
    if spec.curve_ids is not None:
        wanted = {str(c) for c in spec.curve_ids}
        used = [c for c in used if c in wanted]
        if not used:
            raise SensitivityInvalidError(
                "None of sensitivity.curve_ids is a curve the book's trades use.",
                "sensitivity.curve_ids",
            )
    curves = await store.pinned_curves(ro, snapshot_id, used)
    if not curves:
        raise SensitivityInvalidError(
            "The book's trades use no curve the snapshot holds: nothing to bump.", "book_id"
        )
    scenarios = sens.plan_scenarios(curves, spec.mode)
    limit = settings.sensitivity_max_scenarios
    if len(scenarios) > limit:
        raise SensitivityTooManyScenariosError(len(scenarios), limit, len(curves))
    return {"config": spec.model_dump(mode="json"), "scenarios": scenarios}


async def create_run(
    *,
    ctx: AuthContext,
    rw: AsyncEngine,
    ro: AsyncEngine,
    settings: OrchestratorSettings,
    book_id: str,
    snapshot_id: str | None,
    config: RunConfig | None,
    source_run_id: str | None = None,
    position_ids: list[str] | None = None,
    kind: str = "valuation",
    sensitivity: SensitivityConfig | None = None,
) -> RunResponse:
    """Validate, count and queue a run (shared by the create routes)."""

    cfg = config or RunConfig()
    if cfg.max_concurrency is None:
        cfg = cfg.model_copy(update={"max_concurrency": settings.pricing_max_concurrency})
    book = await store.book_for_run(ro, ctx.uid, book_id)
    snapshot = await store.snapshot_for_run(ro, ctx.uid, snapshot_id)
    positions, books = await store.count_positions(
        ro,
        ctx.uid,
        book_id,
        include_sub_books=cfg.include_sub_books,
        products=cfg.products,
        position_ids=position_ids,
    )
    covered = None
    req = None
    if positions and kind != "block_build":
        req = await coverage_mod.requirements(
            ro,
            ctx.uid,
            book_id,
            include_sub_books=cfg.include_sub_books,
            position_ids=position_ids,
        )
        covered = coverage_mod.coverage(
            req, await coverage_mod.snapshot_items(ro, str(snapshot["id"]))
        )
        if not covered["complete"] and not cfg.allow_partial:
            raise SnapshotIncompleteError(
                snapshot_id=str(snapshot["id"]),
                snapshot_name=str(snapshot["name"]),
                as_of=str(snapshot["as_of"]),
                missing=covered["missing_items"],
                affected=covered["positions"] - covered["covered"],
                positions=covered["positions"],
            )
    sensitivity_spec = (
        await _plan_sensitivity(
            ro=ro,
            settings=settings,
            snapshot_id=str(snapshot["id"]),
            req=req,
            spec=sensitivity or SensitivityConfig(),
        )
        if kind == "sensitivity"
        else None
    )
    config_json = cfg.model_dump(mode="json")
    if "batch_size" not in cfg.model_fields_set:
        # Not given: the runner sizes requests by the engine's workers
        # (runs/chunking.py); given: requests of that size.
        config_json.pop("batch_size", None)
    manifest: dict[str, Any] = {
        "market_snapshot": {
            "id": snapshot["id"],
            "name": snapshot["name"],
            "as_of": snapshot["as_of"],
            "source": snapshot["source"],
            "item_count": int(snapshot["item_count"]),
            "quote_count": int(snapshot["quote_count"]),
            "content_hash": snapshot["content_hash"],
        },
        "book": {
            "id": book["id"],
            "name": book["name"],
            "currency": book["currency"],
            "books_in_scope": books,
            "position_count": positions,
        },
        "config": config_json,
        "coverage": (
            {k: covered[k] for k in ("positions", "covered", "complete")}
            | {"missing_count": len(covered["missing_items"])}
            if covered is not None
            else None
        ),
        "engine_version": ENGINE_VERSION,
        "platform_version": ORCHESTRATOR_VERSION,
    }
    if sensitivity_spec is not None:
        scen = sensitivity_spec["scenarios"]
        manifest["sensitivity"] = {
            "scenarios": len(scen),
            "refused": sum(1 for x in scen if x.get("method") == "refused"),
            "curves": len({x["curve_id"] for x in scen}),
        }
    if source_run_id is not None:
        manifest["source_run_id"] = source_run_id
        manifest["rerun_position_count"] = len(position_ids or [])
    run_id = await store.insert_run(
        rw,
        {
            "owner": ctx.uid,
            "book_id": book_id,
            "snapshot_id": snapshot["id"],
            "as_of": snapshot["as_of"],
            "config": config_json,
            "progress": {
                "total": positions,
                "done": 0,
                "priced": 0,
                "refused": 0,
                "failed": 0,
                "timed_out": 0,
                **_scenario_progress(positions, sensitivity_spec),
            },
            "timing": {"queued_at": datetime.now(UTC).isoformat()},
            "engine_version": ENGINE_VERSION,
            "platform_version": ORCHESTRATOR_VERSION,
            "created_by": ctx.email or ctx.uid,
            "manifest": manifest,
            "source_run_id": source_run_id,
            "position_ids": position_ids,
            "kind": kind,
            "sensitivity": sensitivity_spec,
        },
    )
    return _response(await store.get_run(rw, ctx.uid, run_id))


def _scenario_progress(positions: int, spec: dict[str, Any] | None) -> dict[str, int]:
    """A sensitivity run's scenario passes in its progress (``RunProgress``).

    Every position is valued once (``total``) and once per scenario that bumps
    something (``scenarios``): ``scenario_total`` = positions x scenarios.
    """

    if spec is None:
        return {}
    scenarios = sum(1 for s in spec.get("scenarios") or [] if s.get("method") != "refused")
    return {"scenarios": scenarios, "scenario_total": positions * scenarios, "scenario_done": 0}


@router.post(
    "",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=RunResponse,
    responses=error_responses(404, 409),
    summary="Queue a valuation run of a book on a frozen market snapshot",
    description=(
        "Returns the run ``queued``; a runner process picks it up (``GET /v1/runs/{id}`` "
        "shows ``progress``). ``as_of`` is the snapshot's date. ``kind: sensitivity`` "
        "values the book and re-prices it once per bumped curve quote (``sensitivity``; "
        "results: ``GET /v1/runs/{id}/sensitivities``). 404 ``book_not_found`` / "
        "``market_snapshot_not_found``, 409 ``market_snapshot_not_frozen``, 422 "
        "``sensitivity_too_many_scenarios`` / ``sensitivity_invalid``."
    ),
)
async def post_run(
    payload: RunCreate,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> RunResponse:
    if payload.kind != "sensitivity" and payload.sensitivity is not None:
        raise SensitivityInvalidError(
            "sensitivity is only accepted with kind sensitivity.", "sensitivity"
        )
    return await create_run(
        ctx=ctx,
        rw=rw,
        ro=ro,
        settings=settings,
        book_id=str(payload.book_id),
        snapshot_id=str(payload.market_snapshot_id),
        config=payload.config,
        kind=payload.kind,
        sensitivity=payload.sensitivity,
    )


@router.post(
    "/sensitivity-preview",
    response_model=SensitivityPreview,
    responses=error_responses(404, 409),
    summary="Preview a sensitivity run: the curves a book's trades use and the scenario count",
    description=(
        "Nothing is queued. ``curves`` lists every curve the book's positions read that the "
        "snapshot holds (``selected``: in the scope of ``sensitivity.curve_ids``, all when "
        "null) with its points and the scenarios it adds; ``scenarios`` is what "
        "``POST /v1/runs`` with ``kind: sensitivity`` would plan, ``within_limit`` against "
        "SENSITIVITY_MAX_SCENARIOS. 404 ``book_not_found`` / ``market_snapshot_not_found``, "
        "409 ``market_snapshot_not_frozen``, 422 ``market_snapshot_required``."
    ),
)
async def sensitivity_preview(
    payload: SensitivityPreviewRequest,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> SensitivityPreview:
    spec = payload.sensitivity or SensitivityConfig()
    await store.book_for_run(ro, ctx.uid, str(payload.book_id))
    snapshot = await store.snapshot_for_run(
        ro, ctx.uid, str(payload.market_snapshot_id) if payload.market_snapshot_id else None
    )
    req = await coverage_mod.requirements(
        ro, ctx.uid, str(payload.book_id), include_sub_books=payload.include_sub_books
    )
    used = {obj: v for (kind, obj), v in req.objects.items() if kind == "curve"}
    curves = await store.pinned_curves(ro, str(snapshot["id"]), sorted(used))
    wanted = {str(c) for c in spec.curve_ids} if spec.curve_ids is not None else None
    out: list[SensitivityPreviewCurve] = []
    total = refused = 0
    for curve in curves:
        plan = sens.plan_scenarios([curve], spec.mode)
        bad = sum(1 for x in plan if x.get("method") == "refused")
        points = len(curve.get("points") or [])
        not_rate = sum(1 for pt in curve.get("points") or [] if sens.classify_point(pt)[0] is None)
        selected = wanted is None or str(curve["id"]) in wanted
        if selected:
            total += len(plan)
            refused += bad
        out.append(
            SensitivityPreviewCurve(
                curve_id=curve["id"],
                curve_name=curve.get("name"),
                currency=curve.get("currency"),
                points=points,
                bumpable=points - not_rate,
                refused=not_rate,
                positions=int(used.get(str(curve["id"]), {}).get("positions") or 0),
                selected=selected,
                scenarios=len(plan),
            )
        )
    limit = settings.sensitivity_max_scenarios
    return SensitivityPreview(
        book_id=payload.book_id,
        market_snapshot_id=snapshot["id"],
        bump_bp=spec.bump_bp,
        mode=spec.mode,
        curves=out,
        scenarios=total,
        refused=refused,
        limit=limit,
        within_limit=total <= limit,
    )


@book_value_router.post(
    "/{book_id}:value",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=RunResponse,
    responses=error_responses(401, 404, 409, 422, 503),
    summary="Value a book: queue a run on the latest frozen snapshot",
    description=(
        "Shortcut for ``POST /v1/runs``: the snapshot defaults to the caller's latest "
        "frozen one (by ``as_of``); 422 ``market_snapshot_required`` when there is none."
    ),
)
async def value_book(
    *,
    book_id: UUID,
    payload: BookValueRequest | None = None,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> RunResponse:
    body = payload or BookValueRequest()
    return await create_run(
        ctx=ctx,
        rw=rw,
        ro=ro,
        settings=settings,
        book_id=str(book_id),
        snapshot_id=str(body.market_snapshot_id) if body.market_snapshot_id else None,
        config=body.config,
    )


@router.get(
    "",
    response_model=RunPage,
    summary="List runs (newest first)",
)
async def list_runs(
    *,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    book_id: UUID | None = Query(default=None),
    status_: RunStatus | None = Query(default=None, alias="status"),
    market_snapshot_id: UUID | None = Query(default=None),
    date_from: date | None = Query(default=None, description="as_of on or after."),
    date_to: date | None = Query(default=None, description="as_of on or before."),
    kind: Literal["valuation", "pnl_roll", "sensitivity", "block_build", "all"] = Query(
        default="valuation",
        description=(
            "``valuation`` (default): the valuations of books; ``pnl_roll``: the passes "
            "P&L reports queued; ``sensitivity``: curve-bump runs; ``block_build``: "
            "trade-block builds; ``all``."
        ),
    ),
    pnl_report_id: UUID | None = Query(default=None, description="The runs a P&L report queued."),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> RunPage:
    rows = await store.list_runs(
        ro,
        ctx.uid,
        book_id=str(book_id) if book_id else None,
        status=status_,
        date_from=date_from,
        date_to=date_to,
        market_snapshot_id=str(market_snapshot_id) if market_snapshot_id else None,
        limit=limit + 1,
        offset=offset,
        kind=None if kind == "all" or pnl_report_id is not None else kind,
        pnl_report_id=str(pnl_report_id) if pnl_report_id else None,
    )
    has_more = len(rows) > limit
    return RunPage(
        items=[_response(r) for r in rows[:limit]],
        page=PageMeta(limit=limit, offset=offset, has_more=has_more),
    )


@router.get(
    "/{run_id}",
    response_model=RunResponse,
    responses=error_responses(404),
    summary="One run with its progress",
)
async def read_run(
    run_id: str,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> RunResponse:
    return _response(await store.get_run(ro, ctx.uid, run_id))


def _error_cause(error: Any) -> dict[str, Any] | None:  # noqa: ANN401 -- stored JSON
    if not isinstance(error, dict) or not error.get("code"):
        return None
    return causes.cause_of(
        str(error["code"]), error.get("message"), error.get("details"), error.get("field")
    )


def _result(row: dict[str, Any], names: dict[str, str] | None = None) -> RunResult:
    error = row.get("error")
    cause = _error_cause(error)
    if cause is not None and isinstance(error, dict):
        row = {**row, "error": {**error, "cause": causes.with_names(cause, names or {})}}
    return RunResult.model_validate(row)


async def _cause_names(
    ro: AsyncEngine, owner_uid: str, found: list[dict[str, Any] | None]
) -> dict[str, str]:
    wanted = causes.missing_names(found)
    return await store.object_names(ro, owner_uid, wanted) if wanted else {}


def _cause_groups(
    rows: list[dict[str, Any]], names: dict[str, str]
) -> dict[tuple[str, str], dict[str, Any]]:
    """Per (status, code): its causes with counts, most frequent first."""

    groups: dict[tuple[str, str], dict[str, Any]] = {}
    for r in rows:
        detail = r.get("detail")
        details = [detail] if isinstance(detail, dict) else []
        cause = causes.with_names(
            causes.cause_of(str(r["code"]), r.get("message"), details, r.get("field")), names
        )
        n_more = int(r.get("n_details") or 0) - 1
        if n_more > 0 and cause.get("type") in ("market_object_missing", "quote_missing"):
            cause["more"] = n_more
        group = groups.setdefault((str(r["status"]), str(r["code"])), {"causes": {}, "details": {}})
        key = causes.cause_key(cause)
        have = group["causes"].get(key)
        if have is None:
            group["causes"][key] = {**cause, "count": int(r["count"])}
            group["details"][key] = details or None
        else:
            have["count"] += int(r["count"])
    for group in groups.values():
        ordered = sorted(group["causes"].items(), key=lambda kv: -int(kv[1]["count"]))
        group["ordered"] = [c for _k, c in ordered]
        group["sample_details"] = group["details"][ordered[0][0]] if ordered else None
    return groups


@router.get(
    "/{run_id}/results",
    response_model=RunResultPage,
    responses=error_responses(404),
    summary="A run's results (paged, filtered, sorted; totals by status)",
    description=(
        "``status`` (priced / refused / failed / timed_out), ``product_kind``, ``book_id`` "
        "(a sub-book), "
        "``q`` (trade name substring, or a trade / priced row / position id, or an error "
        "code), ``sort`` one of " + ", ".join(store.RESULT_SORT_KEYS) + " ('-' descending; "
        "default ``seq``, the position order). ``totals`` counts by status with the other "
        "filters applied."
    ),
)
async def run_results(
    *,
    run_id: str,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    status_: ResultStatus | None = Query(default=None, alias="status"),
    product_kind: ProductKind | None = Query(default=None),
    book_id: UUID | None = Query(default=None),
    q: str | None = Query(default=None, max_length=200),
    sort: str | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
) -> RunResultPage:
    await store.get_run(ro, ctx.uid, run_id)
    try:
        store.result_order(sort)
    except ValueError as exc:
        raise _bad_input(
            "sort",
            f"must be one of {', '.join(store.RESULT_SORT_KEYS)}, optionally prefixed with '-'",
        ) from exc
    rows, total, totals = await store.results_page(
        ro,
        run_id,
        status=status_,
        product_kind=product_kind,
        q=q,
        book_id=str(book_id) if book_id else None,
        sort=sort,
        limit=limit,
        offset=offset,
    )
    names = await _cause_names(ro, ctx.uid, [_error_cause(r.get("error")) for r in rows])
    return RunResultPage(
        items=[_result(r, names) for r in rows],
        page=CountedPageMeta(
            limit=limit,
            offset=offset,
            has_more=offset + len(rows) < total,
            total=total,
            total_exact=True,
        ),
        totals=ResultTotals(**totals),
    )


def _buckets(rows: list[dict[str, Any]], ccy_rows: list[dict[str, Any]]) -> list[SummaryBucket]:
    by_key: dict[str | None, dict[str, float]] = {}
    for r in ccy_rows:
        if r["npv"] is None:
            continue
        by_key.setdefault(r["key"], {})[str(r["ccy"] or "?")] = float(r["npv"])
    return [
        SummaryBucket(
            key=r["key"],
            name=r.get("name"),
            count=int(r["count"]),
            priced=int(r["priced"]),
            refused=int(r["refused"]),
            failed=int(r["failed"]),
            timed_out=int(r.get("timed_out") or 0),
            npv=by_key.get(r["key"], {}),
            npv_reporting=float(r["npv_reporting"]) if r["npv_reporting"] is not None else None,
            fx_missing=int(r["fx_missing"]),
        )
        for r in rows
    ]


@router.get(
    "/{run_id}/summary",
    response_model=RunSummary,
    responses=error_responses(404),
    summary="A run's totals: NPV by currency, by product and by sub-book; counts; errors",
    description=(
        "Sums of ``position_npv`` (NPV x quantity) per trade currency, and of "
        "``npv_reporting`` (in the book currency) over the priced trades whose currency the "
        "snapshot can convert (``fx_missing`` counts the others). ``errors`` groups the "
        "refused / failed results by error code."
    ),
)
async def run_summary(
    run_id: str,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> RunSummary:
    run = await store.get_run(ro, ctx.uid, run_id)
    agg = await store.summary_rows(ro, run_id)
    cause_rows = await store.error_cause_rows(ro, run_id)
    names = await _cause_names(
        ro,
        ctx.uid,
        [
            causes.cause_of(
                str(r["code"]),
                r.get("message"),
                [r["detail"]] if isinstance(r.get("detail"), dict) else [],
            )
            for r in cause_rows
        ],
    )
    cause_groups = _cause_groups(cause_rows, names)
    by_currency = _buckets(agg["currency"], agg["currency_ccy"])
    counts = ResultTotals(
        priced=sum(b.priced for b in by_currency),
        refused=sum(b.refused for b in by_currency),
        failed=sum(b.failed for b in by_currency),
        timed_out=sum(b.timed_out for b in by_currency),
    )
    npv_by_ccy: dict[str, float] = {}
    for b in by_currency:
        for ccy, v in b.npv.items():
            npv_by_ccy[ccy] = npv_by_ccy.get(ccy, 0.0) + v
    reporting = [b.npv_reporting for b in by_currency if b.npv_reporting is not None]
    return RunSummary(
        run_id=UUID(run_id),
        status=run["status"],
        reporting_currency=(run.get("manifest") or {}).get("book", {}).get("currency"),
        counts=counts,
        npv_by_currency=npv_by_ccy,
        npv_reporting=sum(reporting) if reporting else None,
        fx_missing=sum(b.fx_missing for b in by_currency),
        by_currency=by_currency,
        by_product=_buckets(agg["product"], agg["product_ccy"]),
        by_book=_buckets(agg["book"], agg["book_ccy"]),
        errors=[_error_bucket(e, cause_groups) for e in agg["errors"]],
    )


def _error_bucket(e: dict[str, Any], groups: dict[tuple[str, str], dict[str, Any]]) -> ErrorBucket:
    group = groups.get((str(e["status"]), str(e["code"]))) or {}
    ordered: list[dict[str, Any]] = group.get("ordered") or []
    listed = ordered[:MAX_CAUSES]
    count = int(e["count"])
    return ErrorBucket(
        status=e["status"],
        code=e["code"],
        count=count,
        sample_message=e["sample_message"],
        cause=(
            {k: v for k, v in listed[0].items() if k != "count"} if listed else None  # type: ignore[arg-type]
        ),
        causes=listed,  # type: ignore[arg-type]
        causes_more=max(0, count - sum(int(c["count"]) for c in listed)),
        sample_details=group.get("sample_details"),
    )


@router.post(
    "/{run_id}:cancel",
    response_model=RunResponse,
    responses=error_responses(404, 409),
    summary="Cancel a run",
    description=(
        "A queued run is cancelled at once; a running one stops before its next batch "
        "(``cancel_requested`` until then; results so far are kept). 409 "
        "``run_not_cancellable`` for a finished run."
    ),
)
async def cancel_run(
    run_id: str,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
) -> RunResponse:
    await store.get_run(rw, ctx.uid, run_id)
    await store.request_cancel(rw, ctx.uid, run_id)
    return _response(await store.get_run(rw, ctx.uid, run_id))


@router.post(
    "/{run_id}:rerun-failed",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=RunResponse,
    responses=error_responses(404, 409),
    summary="Queue a new run over the refused and failed trades of a run",
    description=(
        "Same book, snapshot and config; only the positions whose result is refused or "
        "failed (``source_run_id`` names the original). 409 ``run_not_finished`` while the "
        "run is queued or running, 409 ``run_nothing_to_rerun`` when every trade priced."
    ),
)
async def rerun_failed(
    run_id: str,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> RunResponse:
    run = await store.get_run(ro, ctx.uid, run_id)
    store.check_rerunnable(run)
    if run.get("kind") != "valuation":
        raise RunKindNotRerunnableError(run_id, str(run.get("kind")))
    ids = store.require_ids(run_id, await store.unpriced_position_ids(ro, run_id))
    config = RunConfig.model_validate(run.get("config") or {})
    return await create_run(
        ctx=ctx,
        rw=rw,
        ro=ro,
        settings=settings,
        book_id=str(run["book_id"]),
        snapshot_id=str(run["market_snapshot_id"]),
        config=config,
        source_run_id=run_id,
        position_ids=ids,
    )


_CSV_COLUMNS: tuple[str, ...] = (
    "seq",
    "position_id",
    "book_name",
    "product_kind",
    "trade_id",
    "priced_trade_id",
    "trade_name",
    "quantity",
    "status",
    "npv",
    "currency",
    "position_npv",
    "npv_reporting",
    "reporting_currency",
    "fx_rate",
    "fx_missing",
    "error_code",
    "error_message",
    "measures",
    "pricing_history_id",
)


def _csv_line(values: list[Any]) -> str:
    buf = io.StringIO()
    csv.writer(buf, lineterminator="\n").writerow(values)
    return buf.getvalue()


@router.get(
    "/{run_id}/export.csv",
    response_class=StreamingResponse,
    responses={**error_responses(404), 200: {"content": {"text/csv": {}}}},
    summary="A run's results as CSV (every row, position order)",
)
async def export_csv(
    run_id: str,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> StreamingResponse:
    run = await store.get_run(ro, ctx.uid, run_id)

    async def body() -> AsyncIterator[str]:
        yield _csv_line(list(_CSV_COLUMNS))
        async for chunk in store.iter_results(ro, run_id):
            for r in chunk:
                err = r.get("error") or {}
                yield _csv_line(
                    [
                        r["seq"],
                        r["position_id"],
                        r.get("book_name"),
                        r["product_kind"],
                        r["trade_id"],
                        r.get("priced_trade_id"),
                        r.get("trade_name"),
                        repr(r["quantity"]),
                        r["status"],
                        repr(r["npv"]) if r.get("npv") is not None else "",
                        r.get("currency"),
                        repr(r["position_npv"]) if r.get("position_npv") is not None else "",
                        repr(r["npv_reporting"]) if r.get("npv_reporting") is not None else "",
                        r.get("reporting_currency"),
                        repr(r["fx_rate"]) if r.get("fx_rate") is not None else "",
                        "true" if r.get("fx_missing") else "false",
                        err.get("code", ""),
                        err.get("message", ""),
                        json.dumps(r.get("measures") or {}, sort_keys=True),
                        r.get("pricing_history_id"),
                    ]
                )

    filename = f"run-{run['as_of']}-{run_id[:8]}.csv"
    return StreamingResponse(
        body(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


__all__ = ["book_value_router", "create_run", "router"]
