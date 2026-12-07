"""``/v1/pnl-reports``: day-over-day P&L of a book between two valuation runs.

A report is created ``queued`` here (with the snapshot diff in its context)
and computed by a runner process (:mod:`quantra_orchestrator.pnl.worker`).
See ``docs/portfolio.md`` ("P&L reports").
"""

from __future__ import annotations

import contextlib
import csv
import io
import json
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response, status
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_orchestrator.api.version import ENGINE_VERSION, ORCHESTRATOR_VERSION
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import get_app_ro_engine, get_app_rw_engine
from quantra_orchestrator.data.routers import _bad_input
from quantra_orchestrator.data.schemas import CountedPageMeta, PageMeta
from quantra_orchestrator.pnl import store
from quantra_orchestrator.pnl.diff import (
    ROLL_KINDS,
    diff_snapshots,
    factor_changes,
    factor_pin,
    load_content,
    roll_overrides,
)
from quantra_orchestrator.pnl.errors import (
    PnlRunMismatchError,
    PnlRunNotUsableError,
    PnlTooManyFactorsError,
)
from quantra_orchestrator.pnl.schemas import (
    MAX_FACTORS,
    LineCategory,
    LineStatus,
    LineTotals,
    PnlLine,
    PnlLinePage,
    PnlProgress,
    PnlReport,
    PnlReportCreate,
    PnlReportPage,
    ReportStatus,
)
from quantra_orchestrator.portfolio import coverage
from quantra_orchestrator.portfolio.kinds import ProductKind
from quantra_orchestrator.runs import store as runs_store
from quantra_orchestrator.runs.api import create_run
from quantra_orchestrator.runs.errors import RunNotCancellableError, RunNotFoundError
from quantra_orchestrator.runs.schemas import RunConfig
from quantra_orchestrator.schemas import error_responses
from quantra_orchestrator.settings import OrchestratorSettings, get_orchestrator_settings

router = APIRouter(
    prefix="/v1/pnl-reports",
    tags=["portfolio", "pnl"],
    responses=error_responses(401, 422, 503),
)

_USABLE = ("queued", "running", "done")
_SUMMARY_KEYS = (
    "reporting_currency",
    "fx_missing",
    "fx_missing_currencies",
    "totals",
    "explain",
    "waterfall",
    "counts",
    "breakdowns",
    "top_movers",
    "top_refused",
)


def _response(row: dict[str, Any], *, full: bool = True) -> PnlReport:
    summary = dict(row.get("summary") or {})
    context = dict(row.get("context") or {})
    data: dict[str, Any] = {
        "id": row["id"],
        "book_id": row["book_id"],
        "book_name": row.get("book_name"),
        "run_a_id": row["run_a_id"],
        "run_b_id": row["run_b_id"],
        "snapshot_a_id": row["market_snapshot_a_id"],
        "snapshot_b_id": row["market_snapshot_b_id"],
        "as_of_a": row["as_of_a"],
        "as_of_b": row["as_of_b"],
        "explain_by_factor": row["explain_by_factor"],
        "status": row["status"],
        "progress": PnlProgress.model_validate(
            {"stage": row.get("stage") or "runs", **(row.get("progress") or {})}
        ),
        "roll_run_id": row.get("roll_run_id"),
        "cash_run_id": row.get("cash_run_id"),
        "factor_runs": row.get("factor_runs") or [],
        "context": context if full else {},
        "timing": row.get("timing") or {},
        "error": row.get("error"),
        "created_by": row.get("created_by"),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }
    data["reporting_currency"] = summary.get("reporting_currency") or (
        context.get("book") or {}
    ).get("currency")
    for key in _SUMMARY_KEYS[1:]:
        if key in ("breakdowns", "top_movers", "top_refused", "waterfall") and not full:
            continue
        data[key] = summary.get(key)
    if not full:
        data["factor_runs"] = []
    return PnlReport.model_validate(data)


async def _usable_run(
    ro: AsyncEngine, owner: str, run_id: str, *, book_id: str, field: str
) -> dict[str, Any]:
    try:
        run = await runs_store.get_run(ro, owner, run_id)
    except RunNotFoundError as exc:
        exc.details = [{"entity": "run", "id": run_id, "field": field}]
        raise
    if run.get("kind") != "valuation":
        raise PnlRunMismatchError(
            f"Run {run_id} is a {run.get('kind')} pass, not a valuation run.",
            [{"field": field, "id": run_id, "rule": "not_a_valuation"}],
        )
    if str(run["book_id"]) != book_id:
        raise PnlRunMismatchError(
            f"Run {run_id} values another book ({run.get('book_name')}).",
            [{"field": field, "id": run_id, "book_id": str(run["book_id"]), "rule": "other_book"}],
        )
    if run["status"] not in _USABLE:
        raise PnlRunNotUsableError(run_id, str(run["status"]), field=field)
    return run


async def _run_on_snapshot(
    *,
    ctx: AuthContext,
    rw: AsyncEngine,
    ro: AsyncEngine,
    settings: OrchestratorSettings,
    book_id: str,
    snapshot_id: str,
    config: RunConfig | None = None,
) -> dict[str, Any]:
    """The book's valuation run on a snapshot (reused when there is one), else a new one."""

    await runs_store.snapshot_for_run(ro, ctx.uid, snapshot_id)
    existing = await runs_store.list_runs(
        ro,
        ctx.uid,
        book_id=book_id,
        status=None,
        date_from=None,
        date_to=None,
        market_snapshot_id=snapshot_id,
        limit=50,
        offset=0,
    )
    for run in existing:
        used = run.get("config") or {}
        if (
            run["status"] in _USABLE
            and run.get("source_run_id") is None
            and run.get("position_ids") is None
            and not used.get("products")
            and used.get("include_sub_books", True)
        ):
            return run
    created = await create_run(
        ctx=ctx,
        rw=rw,
        ro=ro,
        settings=settings,
        book_id=book_id,
        snapshot_id=snapshot_id,
        config=config,
    )
    return await runs_store.get_run(rw, ctx.uid, str(created.id))


@router.post(
    "",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=PnlReport,
    responses=error_responses(404, 409),
    summary="Queue a P&L report of a book between two valuation runs (or two snapshots)",
    description=(
        "Runs A (older) and B (newer) of the same book, or two frozen snapshots (the book's "
        "run on each is reused, else queued). A runner waits for both runs, prices the "
        "common trades on snapshot A at B's date (the carry pass), then computes the "
        "report. 404 ``book_not_found`` / ``run_not_found`` / ``market_snapshot_not_found``; "
        "409 ``pnl_run_not_usable`` (a failed or cancelled run); 422 "
        "``pnl_runs_not_comparable`` (another book, not a valuation, the same run, A after "
        f"B), ``pnl_too_many_factors`` (explain_by_factor with more than {MAX_FACTORS} "
        "changed market objects)."
    ),
)
async def post_report(
    payload: PnlReportCreate,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> PnlReport:
    book_id = str(payload.book_id)
    book = await runs_store.book_for_run(ro, ctx.uid, book_id)
    # Validate everything before anything is queued: in snapshots mode the
    # runs are created last, so a refusal (too many factors...) queues nothing.
    run_a: dict[str, Any] | None = None
    run_b: dict[str, Any] | None = None
    if payload.run_a_id is not None and payload.run_b_id is not None:
        run_a = await _usable_run(
            ro, ctx.uid, str(payload.run_a_id), book_id=book_id, field="run_a_id"
        )
        run_b = await _usable_run(
            ro, ctx.uid, str(payload.run_b_id), book_id=book_id, field="run_b_id"
        )
        if str(run_a["id"]) == str(run_b["id"]):
            raise PnlRunMismatchError(
                "Run A and run B are the same run.", [{"field": "run_b_id", "rule": "same_run"}]
            )
        if run_a["as_of"] > run_b["as_of"]:
            raise PnlRunMismatchError(
                f"Run A is dated {run_a['as_of']}, after run B ({run_b['as_of']}): "
                "A is the older run.",
                [{"field": "run_a_id", "rule": "a_after_b"}],
            )
        snap_a_id, snap_b_id = str(run_a["market_snapshot_id"]), str(run_b["market_snapshot_id"])
        hash_a = ((run_a.get("manifest") or {}).get("market_snapshot") or {}).get("content_hash")
        hash_b = ((run_b.get("manifest") or {}).get("market_snapshot") or {}).get("content_hash")
        include_sub_books = bool((run_b.get("config") or {}).get("include_sub_books", True))
    else:
        assert payload.snapshot_a_id is not None  # nosec B101 -- validated pair
        assert payload.snapshot_b_id is not None  # nosec B101
        snap_a = await runs_store.snapshot_for_run(ro, ctx.uid, str(payload.snapshot_a_id))
        snap_b = await runs_store.snapshot_for_run(ro, ctx.uid, str(payload.snapshot_b_id))
        if snap_a["as_of"] > snap_b["as_of"]:
            raise PnlRunMismatchError(
                f"Snapshot A is dated {snap_a['as_of']}, after snapshot B ({snap_b['as_of']}).",
                [{"field": "snapshot_a_id", "rule": "a_after_b"}],
            )
        if snap_a["id"] == snap_b["id"]:
            raise PnlRunMismatchError(
                "Snapshot A and snapshot B are the same snapshot.",
                [{"field": "snapshot_b_id", "rule": "same_snapshot"}],
            )
        snap_a_id, snap_b_id = str(snap_a["id"]), str(snap_b["id"])
        hash_a, hash_b = snap_a.get("content_hash"), snap_b.get("content_hash")
        include_sub_books = True
    content_a = await load_content(ro, ctx.uid, snap_a_id, content_hash=hash_a)
    content_b = await load_content(ro, ctx.uid, snap_b_id, content_hash=hash_b)
    # Only the market objects the book's positions read count as changes
    # (a scope-all snapshot pins every object of the owner).
    req = await coverage.requirements(ro, ctx.uid, book_id, include_sub_books=include_sub_books)
    diff = diff_snapshots(content_a, content_b, referenced=set(req.objects))
    roll = roll_overrides(diff)
    factor_runs: list[dict[str, Any]] = []
    if payload.explain_by_factor:
        changes = factor_changes(diff)
        if len(changes) > MAX_FACTORS:
            raise PnlTooManyFactorsError(len(changes), MAX_FACTORS)
        factor_runs = [
            {
                **{
                    k: c[k]
                    for k in (
                        "key",
                        "kind",
                        "id",
                        "name",
                        "change",
                        "version_a",
                        "version_b",
                        "quotes_moved",
                    )
                },
                "pin": factor_pin(c, content_b.id, roll),
                "run_id": None,
            }
            for c in changes
        ]
    if run_a is None or run_b is None:
        config = RunConfig(allow_partial=payload.allow_partial)
        run_a = await _run_on_snapshot(
            ctx=ctx,
            rw=rw,
            ro=ro,
            settings=settings,
            book_id=book_id,
            snapshot_id=snap_a_id,
            config=config,
        )
        run_b = await _run_on_snapshot(
            ctx=ctx,
            rw=rw,
            ro=ro,
            settings=settings,
            book_id=book_id,
            snapshot_id=snap_b_id,
            config=config,
        )
    now = datetime.now(UTC).isoformat()
    context = {
        "book": {"id": book["id"], "name": book["name"], "currency": book["currency"]},
        "snapshot_a": content_a.meta(),
        "snapshot_b": content_b.meta(),
        "market_changes": [
            {
                **{k: v for k, v in c.items() if k != "quote_ids"},
                "in_roll": c["kind"] in ROLL_KINDS,
            }
            for c in diff["changes"]
        ],
        # What the roll pass reads at B's version (the indices: their fixings).
        # The roll also reads the index fixings frozen in B (history, like the indices).
        "roll_pin": {**({"overrides": roll} if roll else {}), "fixings_from": content_b.id},
        "quotes_moved": diff["quotes_moved"],
        "quotes_compared": diff["quotes_compared"],
        "referenced_objects": len(req.objects),
        "runs": {
            "a": {
                "id": str(run_a["id"]),
                "as_of": str(run_a["as_of"]),
                "created_by": run_a.get("created_by"),
                "created_at": run_a.get("created_at"),
                "engine_version": run_a.get("engine_version"),
            },
            "b": {
                "id": str(run_b["id"]),
                "as_of": str(run_b["as_of"]),
                "created_by": run_b.get("created_by"),
                "created_at": run_b.get("created_at"),
                "engine_version": run_b.get("engine_version"),
            },
        },
        "include_sub_books": include_sub_books,
        "engine_version": ENGINE_VERSION,
        "platform_version": ORCHESTRATOR_VERSION,
        "created_by": ctx.email or ctx.uid,
        "created_at": now,
    }
    report_id = await store.insert_report(
        rw,
        {
            "owner": ctx.uid,
            "book_id": book_id,
            "run_a_id": str(run_a["id"]),
            "run_b_id": str(run_b["id"]),
            "snapshot_a_id": content_a.id,
            "snapshot_b_id": content_b.id,
            "as_of_a": run_a["as_of"],
            "as_of_b": run_b["as_of"],
            "explain_by_factor": payload.explain_by_factor,
            "progress": {
                "stage": "runs",
                "runs": {
                    "a": {"id": str(run_a["id"]), "status": run_a["status"]},
                    "b": {"id": str(run_b["id"]), "status": run_b["status"]},
                },
            },
            "context": context,
            "timing": {"queued_at": now},
            "created_by": ctx.email or ctx.uid,
        },
    )
    if factor_runs:
        async with rw.begin() as conn:
            await store.update_report(conn, report_id, {"factor_runs": factor_runs})
    return _response(await store.get_report(rw, ctx.uid, report_id))


@router.get("", response_model=PnlReportPage, summary="List P&L reports (newest first)")
async def list_reports(
    *,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    book_id: UUID | None = Query(default=None),
    status_: ReportStatus | None = Query(default=None, alias="status"),
    run_id: UUID | None = Query(default=None, description="Reports using this run as A or B."),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> PnlReportPage:
    rows = await store.list_reports(
        ro,
        ctx.uid,
        book_id=str(book_id) if book_id else None,
        status=status_,
        run_id=str(run_id) if run_id else None,
        limit=limit + 1,
        offset=offset,
    )
    return PnlReportPage(
        items=[_response(r, full=False) for r in rows[:limit]],
        page=PageMeta(limit=limit, offset=offset, has_more=len(rows) > limit),
    )


@router.get(
    "/{report_id}",
    response_model=PnlReport,
    responses=error_responses(404),
    summary="One P&L report: progress, and once done the totals, explain, breakdowns, context",
)
async def read_report(
    report_id: str,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> PnlReport:
    return _response(await store.get_report(ro, ctx.uid, report_id))


@router.get(
    "/{report_id}/lines",
    response_model=PnlLinePage,
    responses=error_responses(404),
    summary="A report's lines, one per trade (paged, filtered, sorted)",
    description=(
        "``status`` (ok / residual / excluded), ``category`` (common / new / removed / "
        "amended), ``product_kind``, ``currency``, ``book_id``, ``q`` (trade name or "
        "counterparty substring, a trade / priced-row id, an error code), ``sort`` one of "
        + ", ".join(store.LINE_SORT_KEYS)
        + " ('-' descending; default ``seq``). ``totals`` counts by status with the other "
        "filters applied."
    ),
)
async def report_lines(
    *,
    report_id: str,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    status_: LineStatus | None = Query(default=None, alias="status"),
    category: LineCategory | None = Query(default=None),
    product_kind: ProductKind | None = Query(default=None),
    currency: str | None = Query(default=None, max_length=3),
    book_id: UUID | None = Query(default=None),
    q: str | None = Query(default=None, max_length=200),
    sort: str | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
) -> PnlLinePage:
    await store.get_report(ro, ctx.uid, report_id)
    try:
        store.line_order(sort)
    except ValueError as exc:
        raise _bad_input(
            "sort",
            f"must be one of {', '.join(store.LINE_SORT_KEYS)}, optionally prefixed with '-'",
        ) from exc
    rows, total, totals = await store.lines_page(
        ro,
        report_id,
        filters={
            "status": status_,
            "category": category,
            "product_kind": product_kind,
            "currency": currency.upper() if currency else None,
            "book_id": str(book_id) if book_id else None,
            "q": q,
        },
        sort=sort,
        limit=limit,
        offset=offset,
    )
    return PnlLinePage(
        items=[PnlLine.model_validate(r) for r in rows],
        page=CountedPageMeta(
            limit=limit,
            offset=offset,
            has_more=offset + len(rows) < total,
            total=total,
            total_exact=True,
        ),
        totals=LineTotals(**totals),
    )


_CSV_COLUMNS: tuple[str, ...] = (
    "seq",
    "category",
    "status",
    "book_name",
    "product_kind",
    "trade_id",
    "priced_trade_id",
    "trade_name",
    "counterparty",
    "currency",
    "quantity_a",
    "quantity_b",
    "npv_a",
    "npv_b",
    "npv_roll",
    "pnl",
    "carry",
    "market",
    "residual",
    "cash",
    "fx_rate",
    "pnl_reporting",
    "carry_reporting",
    "market_reporting",
    "residual_reporting",
    "cash_reporting",
    "driver",
    "error_code",
    "error_message",
    "factors",
)


def _num(value: Any) -> str:  # noqa: ANN401
    return repr(float(value)) if value is not None else ""


def _csv_line(values: list[Any]) -> str:
    buf = io.StringIO()
    csv.writer(buf, lineterminator="\n").writerow(values)
    return buf.getvalue()


@router.get(
    "/{report_id}/export.csv",
    response_class=StreamingResponse,
    responses={**error_responses(404), 200: {"content": {"text/csv": {}}}},
    summary="A report's lines as CSV (every line, in order)",
)
async def export_csv(
    report_id: str,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> StreamingResponse:
    report = await store.get_report(ro, ctx.uid, report_id)
    numeric = {
        "quantity_a",
        "quantity_b",
        "npv_a",
        "npv_b",
        "npv_roll",
        "pnl",
        "carry",
        "market",
        "residual",
        "cash",
        "fx_rate",
        "pnl_reporting",
        "carry_reporting",
        "market_reporting",
        "residual_reporting",
        "cash_reporting",
    }

    async def body() -> AsyncIterator[str]:
        yield _csv_line(list(_CSV_COLUMNS))
        async for chunk in store.iter_lines(ro, report_id):
            for r in chunk:
                err = r.get("error") or {}
                values: list[Any] = []
                for col in _CSV_COLUMNS:
                    if col == "error_code":
                        values.append(err.get("code", ""))
                    elif col == "error_message":
                        values.append(err.get("message", ""))
                    elif col == "factors":
                        values.append(
                            json.dumps(r["factors"], sort_keys=True) if r.get("factors") else ""
                        )
                    elif col in numeric:
                        values.append(_num(r.get(col)))
                    else:
                        v = r.get(col)
                        values.append("" if v is None else v)
                yield _csv_line(values)

    filename = f"pnl-{report['as_of_a']}-{report['as_of_b']}-{report_id[:8]}.csv"
    return StreamingResponse(
        body(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.delete(
    "/{report_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses=error_responses(404),
    summary="Delete a P&L report (its passes still running are cancelled)",
)
async def delete_report(
    report_id: str,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
) -> Response:
    await store.get_report(rw, ctx.uid, report_id)
    deleted = await store.soft_delete(rw, ctx.uid, report_id)
    passes = [deleted.get("roll_run_id"), deleted.get("cash_run_id")] + [
        f.get("run_id") for f in (deleted.get("factor_runs") or [])
    ]
    for run_id in passes:
        if run_id is None:
            continue
        # A pass that already finished has nothing to cancel.
        with contextlib.suppress(RunNotCancellableError, RunNotFoundError):
            await runs_store.request_cancel(rw, ctx.uid, str(run_id))
    return Response(status_code=status.HTTP_204_NO_CONTENT)


__all__ = ["router"]
