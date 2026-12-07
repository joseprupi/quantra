"""``/v1/runs/{id}/sensitivities``: the curve sensitivities of a ``sensitivity`` run.

The run itself is queued by ``POST /v1/runs`` with ``kind: sensitivity`` and
executed by the runner (``runs/sensitivity.py``). See ``docs/portfolio.md``
("Sensitivity runs").
"""

from __future__ import annotations

import csv
import io
from collections.abc import AsyncIterator
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import get_app_ro_engine
from quantra_orchestrator.data.routers import _bad_input
from quantra_orchestrator.data.schemas import CountedPageMeta
from quantra_orchestrator.runs import store
from quantra_orchestrator.runs.errors import RunNotSensitivityError
from quantra_orchestrator.runs.schemas import (
    ResultTotals,
    ScenarioMethod,
    SensitivityCurveTotal,
    SensitivityGroupBy,
    SensitivityPage,
    SensitivityRow,
    SensitivityScenario,
    SensitivityScenarioCounts,
    SensitivitySummary,
    SensitivityTiming,
)
from quantra_orchestrator.schemas import error_responses

router = APIRouter(
    prefix="/v1/runs",
    tags=["portfolio", "runs"],
    responses=error_responses(401, 422, 503),
)

SORT_KEYS: tuple[str, ...] = store.SENS_SORT_KEYS


async def _sens_run(ro: AsyncEngine, owner: str, run_id: UUID) -> dict[str, Any]:
    run = await store.get_run(ro, owner, str(run_id))
    if run.get("kind") != "sensitivity":
        raise RunNotSensitivityError(str(run_id), str(run.get("kind")))
    return run


def _spec(run: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    spec = run.get("sensitivity") or {}
    return dict(spec.get("config") or {}), list(spec.get("scenarios") or [])


@router.get(
    "/{run_id}/sensitivities",
    response_model=SensitivityPage,
    responses=error_responses(404, 409),
    summary="A sensitivity run's deltas grouped by curve, pillar, trade, sub-book, product, ...",
    description=(
        "``delta`` = scenario position NPV - base position NPV, summed over the row's trades, "
        "in ``currency`` (the trades' currency, no FX conversion), for the run's ``bump_bp``. "
        "``group_by``: ``pillar`` (default; one row per curve quote and currency), ``curve``, "
        "``trade`` (paged, default sort ``-abs_delta``), ``sub_book``, ``product``, "
        "``currency``. ``curve_id`` keeps that curve's scenarios, ``trade_id`` one trade's "
        "deltas; ``q`` matches curve, trade, "
        "book or product names; ``sort`` one of " + ", ".join(store.SENS_SORT_KEYS) + " ('-' "
        "descending). 404 ``run_not_found``, 409 ``run_not_sensitivity``."
    ),
)
async def sensitivities(
    *,
    run_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    group_by: SensitivityGroupBy = Query(default="pillar"),
    curve_id: UUID | None = Query(default=None),
    trade_id: UUID | None = Query(
        default=None,
        description=(
            "Only this trade's deltas (the trade record id of the position, ``trade_id`` of "
            "``group_by=trade`` rows): with ``group_by=pillar`` its ladder per curve quote."
        ),
    ),
    q: str | None = Query(default=None, max_length=200),
    sort: str | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
) -> SensitivityPage:
    run = await _sens_run(ro, ctx.uid, run_id)
    config, scenarios = _spec(run)
    if sort is not None:
        try:
            store.sens_order(sort, "name")
        except ValueError as exc:
            raise _bad_input(
                "sort",
                f"must be one of {', '.join(store.SENS_SORT_KEYS)}, optionally prefixed with '-'",
            ) from exc
    rows, total = await store.sensitivity_rows(
        ro,
        str(run_id),
        group_by=group_by,
        scenarios=scenarios,
        curve_id=str(curve_id) if curve_id else None,
        trade_id=str(trade_id) if trade_id else None,
        q=q,
        sort=sort,
        limit=limit,
        offset=offset,
    )
    return SensitivityPage(
        group_by=group_by,
        bump_bp=float(config.get("bump_bp") or 1.0),
        mode=config.get("mode") or "per_quote",
        items=[
            SensitivityRow.model_validate(
                {k: v for k, v in r.items() if k in SensitivityRow.model_fields}
            )
            for r in rows
        ],
        page=CountedPageMeta(
            limit=limit,
            offset=offset,
            has_more=offset + len(rows) < total,
            total=total,
            total_exact=True,
        ),
    )


def _method(scenario: dict[str, Any], stat: dict[str, Any]) -> ScenarioMethod:
    methods = stat.get("methods") or []
    if scenario.get("method") == "refused":
        return "refused"
    if "rebuilt" in methods:
        return "rebuilt"
    if methods:
        return "patched"
    # Planned, but no re-priced market used the curve (or not run yet).
    return "unused"


@router.get(
    "/{run_id}/sensitivities/summary",
    response_model=SensitivitySummary,
    responses=error_responses(404, 409),
    summary="A sensitivity run's base NPV, per-curve totals, scenarios and timing",
)
async def sensitivity_summary(
    run_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> SensitivitySummary:
    run = await _sens_run(ro, ctx.uid, run_id)
    config, scenarios = _spec(run)
    agg = await store.summary_rows(ro, str(run_id))
    base: dict[str, float] = {}
    for r in agg["currency_ccy"]:
        if r["npv"] is not None:
            ccy = str(r["ccy"] or "?")
            base[ccy] = base.get(ccy, 0.0) + float(r["npv"])
    counts = ResultTotals(
        priced=sum(int(r["priced"]) for r in agg["currency"]),
        refused=sum(int(r["refused"]) for r in agg["currency"]),
        failed=sum(int(r["failed"]) for r in agg["currency"]),
        timed_out=sum(int(r.get("timed_out") or 0) for r in agg["currency"]),
    )
    timing: dict[str, Any] = dict((run.get("timing") or {}).get("sensitivity") or {})
    per_scen: dict[str, Any] = dict(timing.pop("scenarios", None) or {})
    by_idx = {int(s["scenario"]): s for s in scenarios}
    curves: dict[tuple[str, str | None], dict[str, Any]] = {}
    quotes: dict[str, int] = {}
    for s in scenarios:
        if s.get("method") != "refused":
            moved = len(s.get("points") or []) or 1
            quotes[str(s["curve_id"])] = quotes.get(str(s["curve_id"]), 0) + moved
    for r in await store.sensitivity_curve_totals(ro, str(run_id)):
        hit = by_idx.get(int(r["scenario"]))
        if hit is None:
            continue
        s = hit
        key = (str(s["curve_id"]), r["currency"])
        cur = curves.setdefault(
            key,
            {
                "curve_id": s["curve_id"],
                "curve_name": s.get("curve_name"),
                "currency": r["currency"],
                "quotes": quotes.get(str(s["curve_id"]), 0),
                "parallel_sum": 0.0,
                "trades": 0,
            },
        )
        cur["parallel_sum"] += float(r["delta"] or 0.0)
        cur["trades"] = max(cur["trades"], int(r["trades"]))
    items: list[SensitivityScenario] = []
    method: ScenarioMethod
    counts_s = SensitivityScenarioCounts(total=len(scenarios))
    for s in scenarios:
        idx = int(s["scenario"])
        stat = per_scen.get(str(idx)) or {}
        method = _method(s, stat)
        if method == "refused":
            counts_s.refused += 1
        elif method == "rebuilt":
            counts_s.rebuilt += 1
        elif method == "patched":
            counts_s.patched += 1
        items.append(
            SensitivityScenario(
                scenario=idx,
                curve_id=s["curve_id"],
                curve_name=s.get("curve_name"),
                quote_index=s.get("quote_index"),
                quote_label=s.get("quote_label"),
                pillar=s.get("pillar"),
                method=method,
                trades=int(stat.get("trades") or 0),
                failed_trades=int(stat.get("failed_trades") or 0),
                code=s.get("code") or stat.get("code"),
                message=s.get("message") or stat.get("message"),
            )
        )
    return SensitivitySummary(
        run_id=run_id,
        status=run["status"],
        bump_bp=float(config.get("bump_bp") or 1.0),
        mode=config.get("mode") or "per_quote",
        base_npv_by_currency=base,
        base_counts=counts,
        curves=[SensitivityCurveTotal(**c) for c in curves.values()],
        scenarios=counts_s,
        scenario_list=items,
        unsupported=dict(timing.pop("unsupported", None) or {}),
        timing=SensitivityTiming.model_validate(timing),
    )


_CSV_COLUMNS: tuple[str, ...] = (
    "scenario",
    "curve_id",
    "curve_name",
    "quote_index",
    "quote_label",
    "pillar",
    "trade_id",
    "trade_name",
    "product_kind",
    "book_name",
    "currency",
    "npv",
    "delta",
)


def _csv_line(values: list[Any]) -> str:
    buf = io.StringIO()
    csv.writer(buf, lineterminator="\n").writerow(values)
    return buf.getvalue()


@router.get(
    "/{run_id}/sensitivities/export.csv",
    response_class=StreamingResponse,
    responses={**error_responses(404, 409), 200: {"content": {"text/csv": {}}}},
    summary="A sensitivity run's deltas per trade and scenario as CSV",
    description=(
        "One line per (position, scenario) that re-priced it: the scenario's quote, the "
        "trade, the scenario NPV per unit (``npv``) and the delta of the position NPV."
    ),
)
async def sensitivities_csv(
    run_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> StreamingResponse:
    run = await _sens_run(ro, ctx.uid, run_id)
    _config, scenarios = _spec(run)
    by_idx = {int(s["scenario"]): s for s in scenarios}

    async def body() -> AsyncIterator[str]:
        yield _csv_line(list(_CSV_COLUMNS))
        async for chunk in store.iter_sensitivities(ro, str(run_id)):
            for r in chunk:
                for idx, npv, delta in zip(r["scenarios"], r["npvs"], r["deltas"], strict=True):
                    s = by_idx.get(int(idx)) or {}
                    yield _csv_line(
                        [
                            idx,
                            s.get("curve_id"),
                            s.get("curve_name"),
                            s.get("quote_index"),
                            s.get("quote_label"),
                            s.get("pillar"),
                            r["trade_id"],
                            r.get("trade_name"),
                            r["product_kind"],
                            r.get("book_name"),
                            r.get("currency"),
                            repr(npv),
                            repr(delta),
                        ]
                    )

    filename = f"sensitivities-{run['as_of']}-{str(run_id)[:8]}.csv"
    return StreamingResponse(
        body(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


__all__ = ["SORT_KEYS", "router"]
