"""SQL of ``app.pnl_reports`` / ``app.pnl_lines`` (owner-scoped reads, runner writes)."""

from __future__ import annotations

import json
import math
import uuid
from collections.abc import AsyncIterator, Sequence
from typing import Any, Final

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_orchestrator.pnl.errors import PnlReportNotFoundError
from quantra_orchestrator.portfolio.kinds import PRODUCT_KINDS

_REPORT_COLUMNS: Final[str] = (
    "p.id, p.owner_uid, p.book_id, p.run_a_id, p.run_b_id, p.market_snapshot_a_id, "
    "p.market_snapshot_b_id, p.as_of_a, p.as_of_b, p.explain_by_factor, p.status, p.stage, "
    "p.progress, p.roll_run_id, p.cash_run_id, p.factor_runs, p.context, p.summary, "
    "p.timing, p.error, "
    "p.created_by, p.created_at, p.updated_at"
)
_REPORT_SELECT: Final[str] = (
    f"SELECT {_REPORT_COLUMNS}, b.name AS book_name FROM app.pnl_reports AS p "  # noqa: S608
    "LEFT JOIN app.books AS b ON b.id = p.book_id "
)
_UUID_KEYS: Final[tuple[str, ...]] = (
    "id",
    "book_id",
    "run_a_id",
    "run_b_id",
    "market_snapshot_a_id",
    "market_snapshot_b_id",
    "roll_run_id",
    "cash_run_id",
)


def _row(raw: Any) -> dict[str, Any]:  # noqa: ANN401 -- a SQLAlchemy RowMapping
    row = dict(raw)
    for key in _UUID_KEYS:
        if row.get(key) is not None:
            row[key] = str(row[key])
    return row


def _dumps(value: Any) -> str:  # noqa: ANN401 -- JSON
    def clean(obj: Any) -> Any:  # noqa: ANN401
        if isinstance(obj, dict):
            return {k: clean(v) for k, v in obj.items()}
        if isinstance(obj, list | tuple):
            return [clean(v) for v in obj]
        if isinstance(obj, float) and not math.isfinite(obj):
            return None
        return obj

    return json.dumps(clean(value), default=str, allow_nan=False)


# --------------------------------------------------------------------------- reports


async def insert_report(rw: AsyncEngine, values: dict[str, Any]) -> str:
    async with rw.begin() as conn:
        row = (
            (
                await conn.execute(
                    text(
                        "INSERT INTO app.pnl_reports (owner_uid, book_id, run_a_id, run_b_id, "
                        "market_snapshot_a_id, market_snapshot_b_id, as_of_a, as_of_b, "
                        "explain_by_factor, progress, context, timing, created_by) VALUES "
                        "(:owner, CAST(:book_id AS uuid), CAST(:run_a AS uuid), "
                        "CAST(:run_b AS uuid), CAST(:snap_a AS uuid), CAST(:snap_b AS uuid), "
                        ":as_of_a, :as_of_b, :factor, CAST(:progress AS jsonb), "
                        "CAST(:context AS jsonb), CAST(:timing AS jsonb), :created_by) "
                        "RETURNING id::text AS id"
                    ),
                    {
                        "owner": values["owner"],
                        "book_id": values["book_id"],
                        "run_a": values["run_a_id"],
                        "run_b": values["run_b_id"],
                        "snap_a": values["snapshot_a_id"],
                        "snap_b": values["snapshot_b_id"],
                        "as_of_a": values["as_of_a"],
                        "as_of_b": values["as_of_b"],
                        "factor": values["explain_by_factor"],
                        "progress": _dumps(values["progress"]),
                        "context": _dumps(values["context"]),
                        "timing": _dumps(values["timing"]),
                        "created_by": values["created_by"],
                    },
                )
            )
            .mappings()
            .one()
        )
    return str(row["id"])


async def get_report(ro: AsyncEngine, owner: str, report_id: str) -> dict[str, Any]:
    try:
        uuid.UUID(report_id)
    except ValueError as exc:
        raise PnlReportNotFoundError(report_id) from exc
    async with ro.connect() as conn:
        row = (
            (
                await conn.execute(
                    text(
                        _REPORT_SELECT + "WHERE p.id = CAST(:id AS uuid) AND p.owner_uid = :owner "
                        "AND p.deleted_at IS NULL"
                    ),
                    {"id": report_id, "owner": owner},
                )
            )
            .mappings()
            .one_or_none()
        )
    if row is None:
        raise PnlReportNotFoundError(report_id)
    return _row(row)


async def list_reports(
    ro: AsyncEngine,
    owner: str,
    *,
    book_id: str | None,
    status: str | None,
    run_id: str | None,
    limit: int,
    offset: int,
) -> list[dict[str, Any]]:
    clauses = ["p.owner_uid = :owner", "p.deleted_at IS NULL"]
    binds: dict[str, Any] = {"owner": owner, "limit": limit, "offset": offset}
    if book_id is not None:
        clauses.append("p.book_id = CAST(:book_id AS uuid)")
        binds["book_id"] = book_id
    if status is not None:
        clauses.append("p.status = :status")
        binds["status"] = status
    if run_id is not None:
        clauses.append("(p.run_a_id = CAST(:run_id AS uuid) OR p.run_b_id = CAST(:run_id AS uuid))")
        binds["run_id"] = run_id
    sql = (
        _REPORT_SELECT
        + "WHERE "
        + " AND ".join(clauses)
        + " ORDER BY p.created_at DESC, p.id DESC LIMIT :limit OFFSET :offset"
    )
    async with ro.connect() as conn:
        rows = (await conn.execute(text(sql), binds)).mappings().all()
    return [_row(r) for r in rows]


async def soft_delete(rw: AsyncEngine, owner: str, report_id: str) -> dict[str, Any]:
    """Soft-delete a report; returns it (the caller cancels its passes)."""

    async with rw.begin() as conn:
        row = (
            (
                await conn.execute(
                    text(
                        "UPDATE app.pnl_reports SET deleted_at = now() "
                        "WHERE id = CAST(:id AS uuid) AND owner_uid = :owner "
                        "AND deleted_at IS NULL "
                        "RETURNING id::text AS id, roll_run_id, cash_run_id, factor_runs"
                    ),
                    {"id": report_id, "owner": owner},
                )
            )
            .mappings()
            .one_or_none()
        )
    if row is None:
        raise PnlReportNotFoundError(report_id)
    return dict(row)


# --------------------------------------------------------------------------- lines

_LINE_SORTS: Final[dict[str, str]] = {
    "seq": "l.seq",
    "pnl": "l.pnl",
    "pnl_reporting": "l.pnl_reporting",
    "abs_pnl": "abs(coalesce(l.pnl_reporting, l.pnl))",
    "npv_a": "l.npv_a",
    "npv_b": "l.npv_b",
    "carry": "l.carry_reporting",
    "market": "l.market_reporting",
    "residual": "l.residual_reporting",
    "cash": "l.cash_reporting",
    "trade_name": "l.trade_name",
    "name": "l.trade_name",
    "product_kind": "l.product_kind",
    "category": "l.category",
    "status": "l.status",
    "currency": "l.currency",
    "book": "l.book_name",
    "counterparty": "l.counterparty",
}
LINE_SORT_KEYS: Final[tuple[str, ...]] = tuple(_LINE_SORTS)


def line_order(sort: str | None) -> str:
    if not sort:
        return "l.seq ASC"
    desc = sort.startswith("-")
    key = sort.lstrip("-+")
    column = _LINE_SORTS.get(key)
    if column is None:
        msg = f"unknown sort key {key!r}"
        raise ValueError(msg)
    return f"{column} {'DESC' if desc else 'ASC'} NULLS LAST, l.seq ASC"


def _line_filters(
    filters: dict[str, Any], *, with_status: bool = True
) -> tuple[list[str], dict[str, Any]]:
    clauses = ["l.report_id = CAST(:report_id AS uuid)"]
    binds: dict[str, Any] = {}
    for key in ("status", "category", "product_kind", "currency"):
        if key == "status" and not with_status:
            continue
        if filters.get(key) is not None:
            clauses.append(f"l.{key} = :{key}")
            binds[key] = filters[key]
    if filters.get("book_id") is not None:
        clauses.append("l.book_id = CAST(:line_book AS uuid)")
        binds["line_book"] = filters["book_id"]
    q = filters.get("q")
    if q:
        clauses.append(
            "(l.trade_name ILIKE :q ESCAPE '\\' OR l.counterparty ILIKE :q ESCAPE '\\' "
            "OR l.trade_id::text = :q_exact OR l.priced_trade_id::text = :q_exact "
            "OR l.error->>'code' = :q_exact)"
        )
        escaped = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        binds["q"] = f"%{escaped}%"
        binds["q_exact"] = q.strip().lower()
    return clauses, binds


async def lines_page(
    ro: AsyncEngine,
    report_id: str,
    *,
    filters: dict[str, Any],
    sort: str | None,
    limit: int,
    offset: int,
) -> tuple[list[dict[str, Any]], int, dict[str, int]]:
    clauses, binds = _line_filters(filters)
    t_clauses, t_binds = _line_filters(filters, with_status=False)
    binds.update({"report_id": report_id, "limit": limit, "offset": offset})
    t_binds["report_id"] = report_id
    sql = (
        f"SELECT l.* FROM app.pnl_lines AS l WHERE {' AND '.join(clauses)} "  # noqa: S608
        f"ORDER BY {line_order(sort)} LIMIT :limit OFFSET :offset"
    )
    totals_sql = (
        "SELECT l.status, count(*) AS n FROM app.pnl_lines AS l "  # noqa: S608
        f"WHERE {' AND '.join(t_clauses)} GROUP BY l.status"
    )
    async with ro.connect() as conn:
        rows = [dict(r) for r in (await conn.execute(text(sql), binds)).mappings().all()]
        totals_rows = (await conn.execute(text(totals_sql), t_binds)).mappings().all()
    totals = {"ok": 0, "residual": 0, "excluded": 0}
    for t in totals_rows:
        totals[str(t["status"])] = int(t["n"])
    status = filters.get("status")
    total = sum(totals.values()) if status is None else totals.get(str(status), 0)
    return rows, total, totals


async def iter_lines(
    ro: AsyncEngine, report_id: str, *, chunk: int = 2000
) -> AsyncIterator[list[dict[str, Any]]]:
    last = -1
    while True:
        async with ro.connect() as conn:
            rows = [
                dict(r)
                for r in (
                    await conn.execute(
                        text(
                            "SELECT l.* FROM app.pnl_lines AS l "
                            "WHERE l.report_id = CAST(:id AS uuid) AND l.seq > :last "
                            "ORDER BY l.seq LIMIT :chunk"
                        ),
                        {"id": report_id, "last": last, "chunk": chunk},
                    )
                )
                .mappings()
                .all()
            ]
        if not rows:
            return
        yield rows
        last = int(rows[-1]["seq"])


_LINE_RECORD: Final[str] = (
    "r(seq int, category text, status text, position_a_id uuid, position_b_id uuid, "
    "book_id uuid, book_name text, product_kind text, trade_id uuid, priced_trade_id uuid, "
    "trade_name text, counterparty text, currency text, quantity_a double precision, "
    "quantity_b double precision, npv_a double precision, npv_b double precision, "
    "npv_roll double precision, pnl double precision, carry double precision, "
    "market double precision, residual double precision, cash double precision, "
    "fx_rate double precision, "
    "fx_missing boolean, pnl_reporting double precision, carry_reporting double precision, "
    "market_reporting double precision, residual_reporting double precision, "
    "cash_reporting double precision, factors jsonb, "
    "driver text, error jsonb, pricing_history_a_id uuid, pricing_history_b_id uuid)"
)
_LINE_COLS: Final[str] = (
    "seq, category, status, position_a_id, position_b_id, book_id, book_name, product_kind, "
    "trade_id, priced_trade_id, trade_name, counterparty, currency, quantity_a, quantity_b, "
    "npv_a, npv_b, npv_roll, pnl, carry, market, residual, cash, fx_rate, fx_missing, "
    "pnl_reporting, carry_reporting, market_reporting, residual_reporting, cash_reporting, "
    "factors, driver, error, "
    "pricing_history_a_id, pricing_history_b_id"
)


async def write_lines(
    conn: Any,  # noqa: ANN401 -- an AsyncConnection in the caller's transaction
    report_id: str,
    lines: Sequence[dict[str, Any]],
    *,
    chunk: int = 5000,
) -> None:
    await conn.execute(
        text("DELETE FROM app.pnl_lines WHERE report_id = CAST(:id AS uuid)"), {"id": report_id}
    )
    for i in range(0, len(lines), chunk):
        await conn.execute(
            text(
                f"INSERT INTO app.pnl_lines (report_id, {_LINE_COLS}) "  # noqa: S608
                f"SELECT CAST(:id AS uuid), {_LINE_COLS} "
                f"FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS {_LINE_RECORD}"
            ),
            {"id": report_id, "rows": _dumps(list(lines[i : i + chunk]))},
        )


# --------------------------------------------------------------------------- runner side


async def active_report_ids(ro: AsyncEngine) -> list[str]:
    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT id::text FROM app.pnl_reports WHERE status IN ('queued', 'running') "
                    "AND deleted_at IS NULL ORDER BY created_at"
                )
            )
        ).all()
    return [str(r[0]) for r in rows]


async def lock_report(conn: Any, report_id: str) -> dict[str, Any] | None:  # noqa: ANN401
    """Lock one active report for this transaction (``None``: taken or finished)."""

    row = (
        (
            await conn.execute(
                text(
                    f"SELECT {_REPORT_COLUMNS} FROM app.pnl_reports AS p "  # noqa: S608
                    "WHERE p.id = CAST(:id AS uuid) AND p.status IN ('queued', 'running') "
                    "AND p.deleted_at IS NULL FOR UPDATE SKIP LOCKED"
                ),
                {"id": report_id},
            )
        )
        .mappings()
        .one_or_none()
    )
    return _row(row) if row is not None else None


async def update_report(conn: Any, report_id: str, values: dict[str, Any]) -> None:  # noqa: ANN401
    sets: list[str] = []
    binds: dict[str, Any] = {"id": report_id}
    for key, value in values.items():
        if key in ("progress", "factor_runs", "context", "summary", "timing", "error"):
            sets.append(f"{key} = CAST(:{key} AS jsonb)")
            binds[key] = _dumps(value) if value is not None else None
        elif key in ("roll_run_id", "cash_run_id"):
            sets.append(f"{key} = CAST(:{key} AS uuid)")
            binds[key] = value
        elif key in ("status", "stage", "claimed_by"):
            sets.append(f"{key} = :{key}")
            binds[key] = value
        else:  # pragma: no cover -- programming error
            msg = f"unknown report column {key}"
            raise ValueError(msg)
    if values.get("claimed_by") is not None:
        sets.append("heartbeat_at = now()")
    await conn.execute(
        text(f"UPDATE app.pnl_reports SET {', '.join(sets)} WHERE id = CAST(:id AS uuid)"),  # noqa: S608
        binds,
    )


async def run_rows(ro: AsyncEngine, run_id: str) -> list[dict[str, Any]]:
    """Every result of a run with the trade version its history row recorded."""

    async with ro.connect() as conn:
        rows = (
            (
                await conn.execute(
                    text(
                        "SELECT rr.position_id::text AS position_id, rr.seq, "
                        "rr.book_id::text AS book_id, b.name AS book_name, rr.product_kind, "
                        "rr.trade_id::text AS trade_id, rr.priced_trade_id::text AS "
                        "priced_trade_id, rr.trade_name, rr.quantity, rr.status, rr.npv, "
                        "rr.currency, rr.error, rr.measures->'cash' AS cash, "
                        "rr.pricing_history_id::text AS "
                        "pricing_history_id, ph.trade_version "
                        "FROM app.run_results AS rr "
                        "LEFT JOIN app.books AS b ON b.id = rr.book_id "
                        "LEFT JOIN app.pricing_history AS ph ON ph.id = rr.pricing_history_id "
                        "WHERE rr.run_id = CAST(:id AS uuid) ORDER BY rr.seq"
                    ),
                    {"id": run_id},
                )
            )
            .mappings()
            .all()
        )
    return [dict(r) for r in rows]


async def counterparties(
    ro: AsyncEngine, owner: str, trades: Sequence[tuple[str, str]]
) -> dict[str, str | None]:
    """``trade id -> counterparty`` (the trade summary) for ``(product_kind, trade_id)`` pairs."""

    by_kind: dict[str, list[str]] = {}
    for kind, tid in trades:
        if kind in PRODUCT_KINDS:
            by_kind.setdefault(kind, []).append(tid)
    out: dict[str, str | None] = {}
    async with ro.connect() as conn:
        for kind, ids in by_kind.items():
            for i in range(0, len(ids), 5000):
                rows = (
                    await conn.execute(
                        text(
                            f"SELECT id::text, counterparty FROM app.{kind} "  # noqa: S608
                            "WHERE owner_uid = :owner AND id = ANY(CAST(:ids AS uuid[]))"
                        ),
                        {"owner": owner, "ids": ids[i : i + 5000]},
                    )
                ).all()
                out.update({str(r[0]): r[1] for r in rows})
    return out


async def trade_requests(
    ro: AsyncEngine, owner: str, kind: str, ids: Sequence[str]
) -> dict[str, dict[str, Any]]:
    """``priced row id -> request`` of one product table (no request column: empty)."""

    if kind not in PRODUCT_KINDS or kind == "commodity_swaps" or not ids:
        return {}
    out: dict[str, dict[str, Any]] = {}
    async with ro.connect() as conn:
        for i in range(0, len(ids), 5000):
            rows = (
                await conn.execute(
                    text(
                        f"SELECT id::text, request FROM app.{kind} "  # noqa: S608
                        "WHERE owner_uid = :owner AND id = ANY(CAST(:ids AS uuid[]))"
                    ),
                    {"owner": owner, "ids": list(ids[i : i + 5000])},
                )
            ).all()
            out.update({str(r[0]): r[1] for r in rows if isinstance(r[1], dict)})
    return out


__all__ = [
    "LINE_SORT_KEYS",
    "active_report_ids",
    "counterparties",
    "get_report",
    "insert_report",
    "iter_lines",
    "line_order",
    "lines_page",
    "list_reports",
    "lock_report",
    "run_rows",
    "soft_delete",
    "trade_requests",
    "update_report",
    "write_lines",
]
