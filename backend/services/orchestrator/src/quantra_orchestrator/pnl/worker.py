"""The runner's P&L step: advance queued / running P&L reports.

Called by the runner loop (:mod:`quantra_orchestrator.runner`) on every poll;
each report moves through stages, one transaction per step, the report row
locked with ``SELECT ... FOR UPDATE SKIP LOCKED`` (several runners never step
the same report at once):

1. ``runs``: wait until runs A and B are ``done`` (a failed or cancelled one
   fails the report). Then queue the ``pnl_roll`` pass: the common unchanged
   trades priced in both runs (B's positions), on snapshot A at B's date;
   the cash pass: the same trades on snapshot A at A's date with their flows,
   keeping the cash each settles in (A, B] (when A is dated before B: the
   roll at B's date no longer holds the flows paid by then); with
   ``explain_by_factor`` one more pass per changed market object. The
   passes are ordinary runs: the runner's task executor prices them.
2. ``roll``: wait until every pass finished (done, failed or cancelled; a
   trade a pass did not price lands in the residual with its reason).
3. ``report``: the arithmetic (:mod:`quantra_orchestrator.pnl.compute`) over
   the stored results, lines and summary written in the same transaction;
   ``done``.
"""

from __future__ import annotations

import json
import time
from datetime import UTC, datetime
from typing import Any

import structlog
from sqlalchemy import text

from quantra_orchestrator.pnl import compute
from quantra_orchestrator.pnl import store as pnl_store
from quantra_orchestrator.pnl.cash import NO_CASH_KINDS, UNAVAILABLE_KINDS
from quantra_orchestrator.portfolio.pinning import load_market_pin, rewrite_pinned
from quantra_orchestrator.runs import store as runs_store
from quantra_orchestrator.runs.executor import RunDeps, fx_table
from quantra_orchestrator.runs.schedule import may_pay_between

_log = structlog.get_logger(__name__)

_FINISHED = ("done", "failed", "cancelled")


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _run_brief(run: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(run["id"]),
        "status": run["status"],
        "progress": run.get("progress") or {},
        "as_of": str(run["as_of"]),
        "wall_ms": (run.get("timing") or {}).get("wall_ms"),
    }


async def advance_reports(deps: RunDeps) -> int:
    """Step every active report once; returns how many moved."""

    moved = 0
    for report_id in await pnl_store.active_report_ids(deps.ro):
        if await advance_one(deps, report_id):
            moved += 1
    return moved


async def advance_one(deps: RunDeps, report_id: str) -> bool:
    try:
        async with deps.rw.begin() as conn:
            report = await pnl_store.lock_report(conn, report_id)
            if report is None:
                return False
            return await _step(deps, conn, report)
    except Exception as exc:
        _log.exception("orchestrator.pnl.step_failed", report_id=report_id)
        await _fail(
            deps,
            report_id,
            {"code": "pnl_report_failed", "message": f"{type(exc).__name__}: {exc}"[:1000]},
        )
        return True


async def _fail(deps: RunDeps, report_id: str, error: dict[str, Any]) -> None:
    async with deps.rw.begin() as conn:
        await conn.execute(
            text(
                "UPDATE app.pnl_reports SET status = 'failed', stage = 'finished', "
                "error = CAST(:error AS jsonb), timing = timing || jsonb_build_object("
                "'finished_at', now()) WHERE id = CAST(:id AS uuid) "
                "AND status IN ('queued', 'running')"
            ),
            {"id": report_id, "error": json.dumps(error, default=str)},
        )


async def _step(deps: RunDeps, conn: Any, report: dict[str, Any]) -> bool:  # noqa: ANN401
    stage = report["stage"]
    if stage == "runs":
        return await _stage_runs(deps, conn, report)
    if stage == "roll":
        return await _stage_roll(deps, conn, report)
    if stage == "report":
        await _stage_report(deps, conn, report)
        return True
    return False


def _progress(report: dict[str, Any], **changes: Any) -> dict[str, Any]:  # noqa: ANN401
    progress = dict(report.get("progress") or {})
    progress.update(changes)
    return progress


async def _stage_runs(deps: RunDeps, conn: Any, report: dict[str, Any]) -> bool:  # noqa: ANN401
    owner = str(report["owner_uid"])
    rid = str(report["id"])
    run_a = await runs_store.get_run(deps.ro, owner, str(report["run_a_id"]))
    run_b = await runs_store.get_run(deps.ro, owner, str(report["run_b_id"]))
    runs = {"a": _run_brief(run_a), "b": _run_brief(run_b)}
    timing = dict(report.get("timing") or {})
    timing.setdefault("started_at", _now())
    for side, run in (("A", run_a), ("B", run_b)):
        if run["status"] in ("failed", "cancelled"):
            await pnl_store.update_report(
                conn,
                rid,
                {
                    "status": "failed",
                    "stage": "finished",
                    "progress": _progress(report, stage="finished", runs=runs),
                    "timing": {**timing, "finished_at": _now()},
                    "error": {
                        "code": "pnl_run_not_usable",
                        "message": f"Run {side} ({run['id']}) ended {run['status']}.",
                        "run_id": str(run["id"]),
                        "side": side,
                    },
                },
            )
            return True
    if run_a["status"] != "done" or run_b["status"] != "done":
        progress = _progress(report, stage="runs", runs=runs)
        if progress == report.get("progress") and report["status"] == "running":
            return False
        await pnl_store.update_report(
            conn, rid, {"status": "running", "progress": progress, "timing": timing}
        )
        return True

    a_rows = await pnl_store.run_rows(deps.ro, str(run_a["id"]))
    b_rows = await pnl_store.run_rows(deps.ro, str(run_b["id"]))
    common = compute.common_positions(a_rows, b_rows)
    timing["runs_ready_at"] = _now()
    roll_run_id: str | None = None
    cash_run_id: str | None = None
    cash_positions = 0
    factor_runs = [dict(f) for f in report.get("factor_runs") or []]
    if common:
        config = dict(run_b.get("config") or {})
        config["products"] = None
        base = {
            "owner": owner,
            "kind": "pnl_roll",
            "book_id": str(run_b["book_id"]),
            "snapshot_id": str(report["market_snapshot_a_id"]),
            "as_of": report["as_of_b"],
            "config": config,
            "progress": {"total": len(common), "done": 0, "priced": 0, "refused": 0, "failed": 0},
            "timing": {"queued_at": _now()},
            "engine_version": run_b.get("engine_version"),
            "platform_version": run_b.get("platform_version"),
            "created_by": report.get("created_by"),
            "position_ids": common,
            "pnl_report_id": rid,
        }
        manifest = {
            "pnl_report_id": rid,
            "market_snapshot": (run_a.get("manifest") or {}).get("market_snapshot"),
            "rolled_from": str(report["as_of_a"]),
            "as_of": str(report["as_of_b"]),
            "book": (run_b.get("manifest") or {}).get("book"),
            "config": config,
            "common_positions": len(common),
        }
        roll_pin = (report.get("context") or {}).get("roll_pin") or None
        roll_run_id = await runs_store.insert_run_conn(
            conn,
            {**base, "pin": roll_pin, "manifest": {**manifest, "pass": "roll", "pin": roll_pin}},
        )
        cash_scope = await _cash_scope(deps, owner, b_rows, set(common), report)
        cash_positions = len(cash_scope)
        if cash_scope:
            # The cash pass: the same trades at A's date with their flows; only
            # the signed sum paid in (A, B] is kept (runs.pin cash_window).
            cash_pin = {
                "cash_window": {
                    "after": str(report["as_of_a"]),
                    "until": str(report["as_of_b"]),
                }
            }
            cash_run_id = await runs_store.insert_run_conn(
                conn,
                {
                    **base,
                    "as_of": report["as_of_a"],
                    "config": {**config, "include_flows": True},
                    "pin": cash_pin,
                    "position_ids": cash_scope,
                    "progress": {
                        "total": len(cash_scope),
                        "done": 0,
                        "priced": 0,
                        "refused": 0,
                        "failed": 0,
                    },
                    "manifest": {
                        **manifest,
                        "pass": "cash",
                        "pin": cash_pin,
                        "cash_positions": len(cash_scope),
                    },
                },
            )
        for factor in factor_runs:
            pin = factor["pin"]
            factor["run_id"] = await runs_store.insert_run_conn(
                conn,
                {
                    **base,
                    "pin": pin,
                    "manifest": {**manifest, "pass": "factor", "factor": factor["key"], "pin": pin},
                },
            )
        timing["roll_queued_at"] = _now()
        stage = "roll"
    else:
        stage = "report"
    await pnl_store.update_report(
        conn,
        rid,
        {
            "status": "running",
            "stage": stage,
            "roll_run_id": roll_run_id,
            "cash_run_id": cash_run_id,
            "factor_runs": factor_runs,
            "progress": _progress(
                report,
                stage=stage,
                runs=runs,
                # Every pass queued above: the roll and each factor pass value the
                # common positions, the cash pass its own scope.
                roll={
                    "total": len(common) * (1 + len(factor_runs)) + cash_positions,
                    "done": 0,
                    "status": "queued" if common else None,
                    "passes": (1 + len(factor_runs) + (1 if cash_run_id else 0)) if common else 0,
                },
            ),
            "timing": timing,
        },
    )
    return True


async def _cash_scope(
    deps: RunDeps,
    owner: str,
    b_rows: list[dict[str, Any]],
    common: set[str],
    report: dict[str, Any],
) -> list[str]:
    """B's positions of the common trades that may settle cash in (A, B].

    Read off the saved trades' schedules (:func:`may_pay_between`, a margin
    of a week): the cash pass prices only those. Products whose response holds
    no flows (CDS, inflation swaps, equity options) and swaptions (nothing
    settles before exercise) are left out.
    """

    after, until = report["as_of_a"], report["as_of_b"]
    if not after < until:
        return []
    by_kind: dict[str, list[dict[str, Any]]] = {}
    for row in b_rows:
        if str(row["position_id"]) in common:
            by_kind.setdefault(str(row["product_kind"]), []).append(row)
    scope: list[str] = []
    for kind, rows in by_kind.items():
        if kind in NO_CASH_KINDS or kind in UNAVAILABLE_KINDS:
            continue
        ids = sorted({str(r["priced_trade_id"]) for r in rows if r.get("priced_trade_id")})
        requests = await pnl_store.trade_requests(deps.ro, owner, kind, ids)
        scope.extend(
            str(r["position_id"])
            for r in rows
            if may_pay_between(kind, requests.get(str(r.get("priced_trade_id"))), after, until)
        )
    return scope


async def _stage_roll(deps: RunDeps, conn: Any, report: dict[str, Any]) -> bool:  # noqa: ANN401
    owner = str(report["owner_uid"])
    rid = str(report["id"])
    passes: list[dict[str, Any]] = []
    for key in ("roll_run_id", "cash_run_id"):
        if report.get(key):
            passes.append(await runs_store.get_run(deps.ro, owner, str(report[key])))
    for factor in report.get("factor_runs") or []:
        if factor.get("run_id"):
            passes.append(await runs_store.get_run(deps.ro, owner, str(factor["run_id"])))
    total = sum(int((p.get("progress") or {}).get("total") or 0) for p in passes)
    done = sum(int((p.get("progress") or {}).get("done") or 0) for p in passes)
    pending = [p for p in passes if p["status"] not in _FINISHED]
    roll = {
        "total": total,
        "done": done,
        "status": "running" if pending else "done",
        "passes": len(passes),
    }
    if pending:
        progress = _progress(report, roll=roll)
        if progress == report.get("progress"):
            return False
        await pnl_store.update_report(conn, rid, {"progress": progress})
        return True
    report["progress"] = _progress(report, roll=roll)
    await _stage_report(deps, conn, report)
    return True


async def _fx(deps: RunDeps, owner: str, snapshot_id: str) -> dict[tuple[str, str], float]:
    pin = await load_market_pin(ro_engine=deps.ro, owner_uid=owner, snapshot_id=snapshot_id)
    sql, _tables = rewrite_pinned(
        "SELECT id, base_currency, quote_currency, rate, quote_id FROM app.fx_spots AS f",
        pin.snapshot_id,
    )
    async with deps.ro.connect() as rconn:
        rows = [dict(r) for r in (await rconn.execute(text(sql))).mappings().all()]
    return fx_table(pin, rows)


def _cash_positions(
    report: dict[str, Any], cash_run: dict[str, Any] | None
) -> frozenset[str] | None:
    """The positions the cash pass priced (empty: no trade could settle; ``None``: no window)."""

    if cash_run is not None:
        return frozenset(str(p) for p in cash_run.get("position_ids") or [])
    if report["as_of_a"] <= report["as_of_b"]:
        return frozenset()
    return None


def _factors(
    report: dict[str, Any], rows_by_run: dict[str, dict[str, Any]]
) -> list[compute.Factor]:
    out: list[compute.Factor] = []
    for f in report.get("factor_runs") or []:
        out.append(
            compute.Factor(
                key=str(f["key"]),
                kind=str(f["kind"]),
                id=str(f["id"]),
                name=f.get("name"),
                change=str(f["change"]),
                version_a=f.get("version_a"),
                version_b=f.get("version_b"),
                quotes_moved=int(f.get("quotes_moved") or 0),
                rows=rows_by_run.get(str(f.get("run_id")), {}),
            )
        )
    return out


async def _stage_report(  # noqa: PLR0915 -- loads the passes, computes, writes
    deps: RunDeps,
    conn: Any,  # noqa: ANN401 -- an AsyncConnection
    report: dict[str, Any],
) -> None:
    started = time.monotonic()
    owner = str(report["owner_uid"])
    rid = str(report["id"])
    context = dict(report.get("context") or {})
    reporting = str((context.get("book") or {}).get("currency") or "")
    if not reporting:
        book = await runs_store.book_for_run(deps.ro, owner, str(report["book_id"]))
        reporting = str(book["currency"])
    a_rows = await pnl_store.run_rows(deps.ro, str(report["run_a_id"]))
    b_rows = await pnl_store.run_rows(deps.ro, str(report["run_b_id"]))
    roll_rows: dict[str, dict[str, Any]] = {}
    roll_run: dict[str, Any] | None = None
    if report.get("roll_run_id"):
        roll_run = await runs_store.get_run(deps.ro, owner, str(report["roll_run_id"]))
        roll_rows = {
            r["position_id"]: r for r in await pnl_store.run_rows(deps.ro, str(roll_run["id"]))
        }
    cash_rows: dict[str, dict[str, Any]] = {}
    cash_run: dict[str, Any] | None = None
    if report.get("cash_run_id"):
        cash_run = await runs_store.get_run(deps.ro, owner, str(report["cash_run_id"]))
        cash_rows = {
            r["position_id"]: r for r in await pnl_store.run_rows(deps.ro, str(cash_run["id"]))
        }
    rows_by_run: dict[str, dict[str, Any]] = {}
    factor_walls: list[float] = []
    for f in report.get("factor_runs") or []:
        if f.get("run_id"):
            run = await runs_store.get_run(deps.ro, owner, str(f["run_id"]))
            factor_walls.append(float((run.get("timing") or {}).get("wall_ms") or 0.0))
            rows_by_run[str(f["run_id"])] = {
                r["position_id"]: r for r in await pnl_store.run_rows(deps.ro, str(f["run_id"]))
            }
    factors = _factors(report, rows_by_run)
    fx = await _fx(deps, owner, str(report["market_snapshot_b_id"]))
    trades = {(str(r["product_kind"]), str(r["trade_id"])) for r in [*a_rows, *b_rows]}
    cps = await pnl_store.counterparties(deps.ro, owner, sorted(trades))
    lines = compute.build_lines(
        a_rows,
        b_rows,
        roll_rows,
        factors=factors,
        fx=fx,
        reporting_currency=reporting,
        counterparties=cps,
        roll_ran=roll_run is not None,
        cash_rows=cash_rows,
        cash_scope=_cash_positions(report, cash_run),
    )
    summary = compute.summarize(lines, reporting_currency=reporting, factors=factors)
    currencies = sorted({str(x["currency"]) for x in lines if x.get("currency")})
    context["fx_rates"] = [
        {
            "currency": c,
            "reporting_currency": reporting,
            "rate": 1.0 if c == reporting else fx.get((c, reporting)),
            "source": "snapshot B" if c != reporting else "same currency",
        }
        for c in currencies
    ]
    if roll_run is not None:
        context.setdefault("runs", {})["roll"] = _run_brief(roll_run)
    if cash_run is not None:
        context.setdefault("runs", {})["cash"] = _run_brief(cash_run)
    await pnl_store.write_lines(conn, rid, lines)
    timing = dict(report.get("timing") or {})
    timing.setdefault("started_at", _now())
    timing["finished_at"] = _now()
    timing["compute_ms"] = round((time.monotonic() - started) * 1000.0, 1)
    if roll_run is not None:
        timing["roll_wall_ms"] = (roll_run.get("timing") or {}).get("wall_ms")
    if cash_run is not None:
        timing["cash_wall_ms"] = (cash_run.get("timing") or {}).get("wall_ms")
    if factor_walls:
        timing["factor_wall_ms"] = round(sum(factor_walls), 1)
    created = report.get("created_at")
    if isinstance(created, datetime):
        timing["wall_ms"] = round((datetime.now(UTC) - created).total_seconds() * 1000.0, 1)
    await pnl_store.update_report(
        conn,
        rid,
        {
            "status": "done",
            "stage": "finished",
            "summary": summary,
            "context": context,
            "progress": _progress(report, stage="finished", lines=len(lines)),
            "timing": timing,
        },
    )
    _log.info(
        "orchestrator.pnl.report_done",
        report_id=rid,
        lines=len(lines),
        compute_ms=timing["compute_ms"],
    )


__all__ = ["advance_one", "advance_reports"]
