"""SQL of ``app.runs`` / ``app.run_results`` (owner-scoped reads, runner writes).

Reads are owner-scoped (another owner's run is 404, like every entity).
Runs are not in the audit trail: a run row is written once by the API
(``queued``) and afterwards only by the runner that holds it (claim,
heartbeat, progress, finish) and by ``:cancel`` (``cancel_requested``).
Results are append-only.
"""

from __future__ import annotations

import json
import math
import uuid
from collections.abc import AsyncIterator, Sequence
from datetime import date
from typing import Any, Final

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_orchestrator.portfolio.errors import (
    BookNotFoundError,
    MarketSnapshotNotFoundError,
    MarketSnapshotNotFrozenError,
)
from quantra_orchestrator.portfolio.kinds import PRODUCT_KINDS
from quantra_orchestrator.runs.adaptive import merge as merge_concurrency
from quantra_orchestrator.runs.errors import (
    NoFrozenSnapshotError,
    NothingToRerunError,
    RunNotCancellableError,
    RunNotFinishedError,
    RunNotFoundError,
)

_RUN_COLUMNS: Final[str] = (
    "r.id, r.owner_uid, r.kind, r.book_id, r.market_snapshot_id, r.as_of, r.config, r.status, "
    "r.progress, r.timing, r.engine_version, r.platform_version, r.created_by, r.manifest, "
    "r.error, r.source_run_id, r.position_ids, r.cancel_requested, r.claimed_by, "
    "r.heartbeat_at, r.attempts, r.created_at, r.updated_at, r.pin, r.pnl_report_id, "
    "r.sensitivity"
)
_RUN_SELECT: Final[str] = (
    f"SELECT {_RUN_COLUMNS}, b.name AS book_name, s.name AS market_snapshot_name, "  # noqa: S608
    "s.warnings AS market_snapshot_warnings "
    "FROM app.runs AS r "
    "LEFT JOIN app.books AS b ON b.id = r.book_id "
    "LEFT JOIN app.market_snapshots AS s ON s.id = r.market_snapshot_id "
)

# Book scope: the book and (optionally) every live book below it.
BOOK_SCOPE_CTE: Final[str] = (
    "WITH RECURSIVE scope(id, depth) AS ("
    "  SELECT b.id, 0 FROM app.books AS b "
    "  WHERE b.id = CAST(:book_id AS uuid) AND b.owner_uid = :owner AND b.deleted_at IS NULL "
    "  UNION ALL "
    "  SELECT c.id, scope.depth + 1 FROM app.books AS c JOIN scope ON c.parent_book_id = scope.id "
    "  WHERE :sub AND c.owner_uid = :owner AND c.deleted_at IS NULL AND scope.depth < 64"
    ") "
)


def _row(raw: Any) -> dict[str, Any]:  # noqa: ANN401 -- a SQLAlchemy RowMapping
    row = dict(raw)
    for key in ("id", "book_id", "market_snapshot_id", "source_run_id", "pnl_report_id"):
        if row.get(key) is not None:
            row[key] = str(row[key])
    return row


# --------------------------------------------------------------------------- create


async def snapshot_for_run(ro: AsyncEngine, owner: str, snapshot_id: str | None) -> dict[str, Any]:
    """The frozen snapshot a run reads, with a content hash (latest frozen when ``None``)."""

    async with ro.connect() as conn:
        if snapshot_id is None:
            row = (
                (
                    await conn.execute(
                        text(
                            "SELECT id::text AS id FROM app.market_snapshots "
                            "WHERE owner_uid = :owner AND deleted_at IS NULL "
                            "AND status = 'frozen' ORDER BY as_of DESC, frozen_at DESC NULLS LAST "
                            "LIMIT 1"
                        ),
                        {"owner": owner},
                    )
                )
                .mappings()
                .one_or_none()
            )
            if row is None:
                raise NoFrozenSnapshotError
            snapshot_id = str(row["id"])
        row = (
            (
                await conn.execute(
                    text(
                        "SELECT s.id::text AS id, s.name, s.as_of, s.status, s.source, "
                        " (SELECT count(*) FROM app.market_snapshot_items AS i "
                        "   WHERE i.snapshot_id = s.id) AS item_count, "
                        " (SELECT count(*) FROM app.market_snapshot_quotes AS q "
                        "   WHERE q.snapshot_id = s.id) AS quote_count, "
                        " md5(coalesce((SELECT string_agg(i.kind || ':' || i.entity_id || ':' "
                        "   || i.version, ',' ORDER BY i.kind, i.entity_id) "
                        "   FROM app.market_snapshot_items AS i WHERE i.snapshot_id = s.id), '')"
                        "  || '|' || coalesce((SELECT string_agg(q.canonical_id || '@' || q.as_of "
                        "   || '=' || q.value::text, ',' ORDER BY q.canonical_id, q.as_of) "
                        "   FROM app.market_snapshot_quotes AS q WHERE q.snapshot_id = s.id), '')"
                        # Frozen index fixings (absent before 0029: the hash is unchanged).
                        "  || coalesce('|f|' || (SELECT string_agg(f.canonical_id || '@' "
                        "   || f.fixing_date || '=' || f.value::text, ',' "
                        "   ORDER BY f.canonical_id, f.fixing_date) "
                        "   FROM app.market_snapshot_fixings AS f WHERE f.snapshot_id = s.id), '')"
                        " ) AS content_hash "
                        "FROM app.market_snapshots AS s "
                        "WHERE s.id = CAST(:id AS uuid) AND s.owner_uid = :owner "
                        "AND s.deleted_at IS NULL"
                    ),
                    {"id": snapshot_id, "owner": owner},
                )
            )
            .mappings()
            .one_or_none()
        )
    if row is None:
        raise MarketSnapshotNotFoundError(snapshot_id)
    if row["status"] != "frozen":
        raise MarketSnapshotNotFrozenError(snapshot_id)
    return dict(row)


async def book_for_run(ro: AsyncEngine, owner: str, book_id: str) -> dict[str, Any]:
    async with ro.connect() as conn:
        row = (
            (
                await conn.execute(
                    text(
                        "SELECT id::text AS id, name, currency FROM app.books "
                        "WHERE id = CAST(:id AS uuid) AND owner_uid = :owner AND deleted_at IS NULL"
                    ),
                    {"id": book_id, "owner": owner},
                )
            )
            .mappings()
            .one_or_none()
        )
    if row is None:
        raise BookNotFoundError(book_id)
    return dict(row)


async def count_positions(
    ro: AsyncEngine,
    owner: str,
    book_id: str,
    *,
    include_sub_books: bool,
    products: Sequence[str] | None,
    position_ids: Sequence[str] | None,
) -> tuple[int, int]:
    """``(positions in scope, books in scope)``."""

    sql = (
        BOOK_SCOPE_CTE  # noqa: S608 -- fixed SQL text, values are binds
        + "SELECT (SELECT count(*) FROM scope) AS books, count(p.id) AS positions "
        "FROM app.positions AS p WHERE p.owner_uid = :owner AND p.deleted_at IS NULL "
        "AND p.book_id IN (SELECT id FROM scope) "
        "AND (CAST(:products AS text[]) IS NULL "
        "  OR p.product_kind = ANY(CAST(:products AS text[]))) "
        "AND (CAST(:pids AS uuid[]) IS NULL OR p.id = ANY(CAST(:pids AS uuid[])))"
    )
    async with ro.connect() as conn:
        row = (
            (
                await conn.execute(
                    text(sql),
                    {
                        "book_id": book_id,
                        "owner": owner,
                        "sub": include_sub_books,
                        "products": list(products) if products else None,
                        "pids": list(position_ids) if position_ids is not None else None,
                    },
                )
            )
            .mappings()
            .one()
        )
    return int(row["positions"]), int(row["books"])


_INSERT_RUN = text(
    "INSERT INTO app.runs (owner_uid, kind, book_id, market_snapshot_id, as_of, config, "
    "progress, timing, engine_version, platform_version, created_by, manifest, "
    "source_run_id, position_ids, pin, pnl_report_id, sensitivity) VALUES (:owner, :kind, "
    "CAST(:book_id AS uuid), "
    "CAST(:snapshot_id AS uuid), :as_of, CAST(:config AS jsonb), CAST(:progress AS jsonb), "
    "CAST(:timing AS jsonb), :engine_version, :platform_version, :created_by, "
    "CAST(:manifest AS jsonb), CAST(:source_run_id AS uuid), CAST(:pids AS uuid[]), "
    "CAST(:pin AS jsonb), CAST(:pnl_report_id AS uuid), CAST(:sensitivity AS jsonb)) "
    "RETURNING id::text AS id"
)


async def insert_run_conn(conn: Any, values: dict[str, Any]) -> str:  # noqa: ANN401 -- connection
    """Insert a run on an open connection (the caller's transaction)."""

    row = (
        (
            await conn.execute(
                _INSERT_RUN,
                {
                    "owner": values["owner"],
                    "kind": values.get("kind") or "valuation",
                    "book_id": values["book_id"],
                    "snapshot_id": values["snapshot_id"],
                    "as_of": values["as_of"],
                    "config": json.dumps(values["config"]),
                    "progress": json.dumps(values["progress"]),
                    "timing": json.dumps(values["timing"]),
                    "engine_version": values["engine_version"],
                    "platform_version": values["platform_version"],
                    "created_by": values["created_by"],
                    "manifest": json.dumps(values["manifest"], default=str),
                    "source_run_id": values.get("source_run_id"),
                    "pids": values.get("position_ids"),
                    "pin": json.dumps(values["pin"]) if values.get("pin") else None,
                    "pnl_report_id": values.get("pnl_report_id"),
                    "sensitivity": (
                        json.dumps(values["sensitivity"], default=str)
                        if values.get("sensitivity")
                        else None
                    ),
                },
            )
        )
        .mappings()
        .one()
    )
    return str(row["id"])


async def insert_run(rw: AsyncEngine, values: dict[str, Any]) -> str:
    async with rw.begin() as conn:
        return await insert_run_conn(conn, values)


# --------------------------------------------------------------------------- reads


async def get_run(ro: AsyncEngine, owner: str, run_id: str) -> dict[str, Any]:
    try:
        uuid.UUID(run_id)
    except ValueError as exc:
        raise RunNotFoundError(run_id) from exc
    async with ro.connect() as conn:
        row = (
            (
                await conn.execute(
                    text(_RUN_SELECT + "WHERE r.id = CAST(:id AS uuid) AND r.owner_uid = :owner"),
                    {"id": run_id, "owner": owner},
                )
            )
            .mappings()
            .one_or_none()
        )
    if row is None:
        raise RunNotFoundError(run_id)
    return _row(row)


async def list_runs(
    ro: AsyncEngine,
    owner: str,
    *,
    book_id: str | None,
    status: str | None,
    date_from: date | None,
    date_to: date | None,
    market_snapshot_id: str | None,
    limit: int,
    offset: int,
    kind: str | None = "valuation",
    pnl_report_id: str | None = None,
) -> list[dict[str, Any]]:
    clauses = ["r.owner_uid = :owner"]
    binds: dict[str, Any] = {"owner": owner, "limit": limit, "offset": offset}
    if kind is not None:
        clauses.append("r.kind = :kind")
        binds["kind"] = kind
    if pnl_report_id is not None:
        clauses.append("r.pnl_report_id = CAST(:pnl_report_id AS uuid)")
        binds["pnl_report_id"] = pnl_report_id
    if book_id is not None:
        clauses.append("r.book_id = CAST(:book_id AS uuid)")
        binds["book_id"] = book_id
    if status is not None:
        clauses.append("r.status = :status")
        binds["status"] = status
    if market_snapshot_id is not None:
        clauses.append("r.market_snapshot_id = CAST(:snap AS uuid)")
        binds["snap"] = market_snapshot_id
    if date_from is not None:
        clauses.append("r.as_of >= :date_from")
        binds["date_from"] = date_from
    if date_to is not None:
        clauses.append("r.as_of <= :date_to")
        binds["date_to"] = date_to
    sql = (
        _RUN_SELECT
        + "WHERE "
        + " AND ".join(clauses)
        + " ORDER BY r.created_at DESC, r.id DESC LIMIT :limit OFFSET :offset"
    )
    async with ro.connect() as conn:
        rows = (await conn.execute(text(sql), binds)).mappings().all()
    return [_row(r) for r in rows]


_RESULT_SORTS: Final[dict[str, str]] = {
    "seq": "rr.seq",
    "npv": "rr.npv",
    "position_npv": "rr.position_npv",
    "npv_reporting": "rr.npv_reporting",
    "trade_name": "rr.trade_name",
    "name": "rr.trade_name",
    "product_kind": "rr.product_kind",
    "status": "rr.status",
    "currency": "rr.currency",
    "quantity": "rr.quantity",
    "book": "b.name",
}
RESULT_SORT_KEYS: Final[tuple[str, ...]] = tuple(_RESULT_SORTS)


def result_order(sort: str | None) -> str:
    """ORDER BY of a results page (``-`` prefix = descending; nulls last)."""

    if not sort:
        return "rr.seq ASC"
    desc = sort.startswith("-")
    key = sort.lstrip("-+")
    column = _RESULT_SORTS.get(key)
    if column is None:
        msg = f"unknown sort key {key!r}"
        raise ValueError(msg)
    return f"{column} {'DESC' if desc else 'ASC'} NULLS LAST, rr.seq ASC"


def _result_filters(
    *,
    status: str | None,
    product_kind: str | None,
    q: str | None,
    book_id: str | None,
    with_status: bool = True,
) -> tuple[list[str], dict[str, Any]]:
    clauses = ["rr.run_id = CAST(:run_id AS uuid)"]
    binds: dict[str, Any] = {}
    if with_status and status is not None:
        clauses.append("rr.status = :status")
        binds["status"] = status
    if product_kind is not None:
        clauses.append("rr.product_kind = :product_kind")
        binds["product_kind"] = product_kind
    if book_id is not None:
        clauses.append("rr.book_id = CAST(:result_book_id AS uuid)")
        binds["result_book_id"] = book_id
    if q:
        clauses.append(
            "(rr.trade_name ILIKE :q ESCAPE '\\' OR rr.trade_id::text = :q_exact "
            "OR rr.priced_trade_id::text = :q_exact OR rr.position_id::text = :q_exact "
            "OR rr.error->>'code' = :q_exact)"
        )
        escaped = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        binds["q"] = f"%{escaped}%"
        binds["q_exact"] = q.strip().lower()
    return clauses, binds


async def results_page(
    ro: AsyncEngine,
    run_id: str,
    *,
    status: str | None,
    product_kind: str | None,
    q: str | None,
    book_id: str | None,
    sort: str | None,
    limit: int,
    offset: int,
) -> tuple[list[dict[str, Any]], int, dict[str, int]]:
    """``(rows, total matching, totals by status)`` (totals ignore the status filter)."""

    clauses, binds = _result_filters(status=status, product_kind=product_kind, q=q, book_id=book_id)
    t_clauses, t_binds = _result_filters(
        status=status, product_kind=product_kind, q=q, book_id=book_id, with_status=False
    )
    binds.update({"run_id": run_id, "limit": limit, "offset": offset})
    t_binds["run_id"] = run_id
    where = " AND ".join(clauses)
    sql = (
        "SELECT rr.*, b.name AS book_name FROM app.run_results AS rr "  # noqa: S608
        "LEFT JOIN app.books AS b ON b.id = rr.book_id "
        f"WHERE {where} ORDER BY {result_order(sort)} LIMIT :limit OFFSET :offset"
    )
    totals_sql = (
        "SELECT rr.status, count(*) AS n FROM app.run_results AS rr "  # noqa: S608
        f"WHERE {' AND '.join(t_clauses)} GROUP BY rr.status"
    )
    async with ro.connect() as conn:
        rows = [dict(r) for r in (await conn.execute(text(sql), binds)).mappings().all()]
        totals_rows = (await conn.execute(text(totals_sql), t_binds)).mappings().all()
    totals = {"priced": 0, "refused": 0, "failed": 0, "timed_out": 0}
    for t in totals_rows:
        totals[str(t["status"])] = int(t["n"])
    total = sum(totals.values()) if status is None else totals.get(status, 0)
    return rows, total, totals


async def error_cause_rows(ro: AsyncEngine, run_id: str) -> list[dict[str, Any]]:
    """A run's refused / failed results grouped by status, code and first detail.

    The first detail (``error->'details'->0``) names the object, date or engine
    text of most errors; the API reads it into a cause (``runs.causes``).
    """

    async with ro.connect() as conn:
        rows = (
            (
                await conn.execute(
                    text(
                        "SELECT rr.status, coalesce(rr.error->>'code', 'unknown') AS code, "
                        "rr.error->'details'->0 AS detail, "
                        "coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(rr.error->'details') "
                        "  = 'array' THEN rr.error->'details' END), 0) AS n_details, "
                        "min(rr.error->>'field') AS field, min(rr.error->>'message') AS message, "
                        "count(*) AS count FROM app.run_results AS rr "
                        "WHERE rr.run_id = CAST(:run_id AS uuid) AND rr.status <> 'priced' "
                        "GROUP BY 1, 2, 3, 4 ORDER BY count(*) DESC LIMIT 2000"
                    ),
                    {"run_id": run_id},
                )
            )
            .mappings()
            .all()
        )
    return [dict(r) for r in rows]


async def object_names(
    ro: AsyncEngine, owner_uid: str, wanted: dict[str, set[str]]
) -> dict[str, str]:
    """``id -> name`` of the caller's objects (``table -> ids``; deleted ones too)."""

    from quantra_orchestrator.runs.causes import NAME_TABLES  # noqa: PLC0415 -- leaf module

    tables = set(NAME_TABLES.values())
    out: dict[str, str] = {}
    async with ro.connect() as conn:
        for table, ids in wanted.items():
            if table not in tables or not ids:
                continue
            rows = await conn.execute(
                text(
                    f"SELECT id::text AS id, name FROM app.{table} "  # noqa: S608 -- fixed map
                    "WHERE owner_uid = :owner AND id = ANY(CAST(:ids AS uuid[]))"
                ),
                {"owner": owner_uid, "ids": sorted(ids)},
            )
            out.update({str(r.id): str(r.name) for r in rows if r.name})
    return out


async def summary_rows(ro: AsyncEngine, run_id: str) -> dict[str, list[dict[str, Any]]]:
    """Aggregates of one run's results by currency, product, book and error."""

    base = (
        "count(*) AS count, "
        "count(*) FILTER (WHERE rr.status = 'priced') AS priced, "
        "count(*) FILTER (WHERE rr.status = 'refused') AS refused, "
        "count(*) FILTER (WHERE rr.status = 'failed') AS failed, "
        "count(*) FILTER (WHERE rr.status = 'timed_out') AS timed_out, "
        "count(*) FILTER (WHERE rr.status = 'priced' AND rr.fx_missing) AS fx_missing, "
        "sum(rr.npv_reporting) FILTER (WHERE rr.status = 'priced') AS npv_reporting"
    )
    by_ccy = (
        "SELECT rr.{col} AS key, rr.currency AS ccy, sum(rr.position_npv) AS npv "
        "FROM app.run_results AS rr WHERE rr.run_id = CAST(:run_id AS uuid) "
        "AND rr.status = 'priced' GROUP BY rr.{col}, rr.currency"
    )
    queries = {
        "currency": (
            f"SELECT rr.currency AS key, NULL AS name, {base} FROM app.run_results AS rr "  # noqa: S608
            "WHERE rr.run_id = CAST(:run_id AS uuid) GROUP BY rr.currency ORDER BY rr.currency"
        ),
        "product": (
            f"SELECT rr.product_kind AS key, NULL AS name, {base} FROM app.run_results AS rr "  # noqa: S608
            "WHERE rr.run_id = CAST(:run_id AS uuid) GROUP BY rr.product_kind "
            "ORDER BY rr.product_kind"
        ),
        "book": (
            f"SELECT rr.book_id::text AS key, b.name AS name, {base} FROM app.run_results AS rr "  # noqa: S608
            "LEFT JOIN app.books AS b ON b.id = rr.book_id "
            "WHERE rr.run_id = CAST(:run_id AS uuid) GROUP BY rr.book_id, b.name ORDER BY b.name"
        ),
        "errors": (
            "SELECT rr.status, coalesce(rr.error->>'code', 'unknown') AS code, count(*) AS count, "
            "min(rr.error->>'message') AS sample_message FROM app.run_results AS rr "
            "WHERE rr.run_id = CAST(:run_id AS uuid) AND rr.status <> 'priced' "
            "GROUP BY rr.status, rr.error->>'code' ORDER BY count(*) DESC"
        ),
        "product_ccy": by_ccy.format(col="product_kind"),
        "book_ccy": by_ccy.format(col="book_id").replace(
            "rr.book_id AS key", "rr.book_id::text AS key"
        ),
        "currency_ccy": by_ccy.format(col="currency"),
    }
    out: dict[str, list[dict[str, Any]]] = {}
    async with ro.connect() as conn:
        for name, sql in queries.items():
            rows = (await conn.execute(text(sql), {"run_id": run_id})).mappings().all()
            out[name] = [dict(r) for r in rows]
    return out


async def iter_results(
    ro: AsyncEngine, run_id: str, *, chunk: int = 2000
) -> AsyncIterator[list[dict[str, Any]]]:
    """Every result of a run in ``seq`` order, ``chunk`` rows at a time (keyset)."""

    last = -1
    while True:
        async with ro.connect() as conn:
            rows = [
                dict(r)
                for r in (
                    await conn.execute(
                        text(
                            "SELECT rr.*, b.name AS book_name FROM app.run_results AS rr "
                            "LEFT JOIN app.books AS b ON b.id = rr.book_id "
                            "WHERE rr.run_id = CAST(:run_id AS uuid) AND rr.seq > :last "
                            "ORDER BY rr.seq LIMIT :chunk"
                        ),
                        {"run_id": run_id, "last": last, "chunk": chunk},
                    )
                )
                .mappings()
                .all()
            ]
        if not rows:
            return
        yield rows
        last = int(rows[-1]["seq"])


async def unpriced_position_ids(ro: AsyncEngine, run_id: str) -> list[str]:
    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT position_id::text AS id FROM app.run_results "
                    "WHERE run_id = CAST(:run_id AS uuid) AND status <> 'priced' ORDER BY seq"
                ),
                {"run_id": run_id},
            )
        ).all()
    return [str(r[0]) for r in rows]


# --------------------------------------------------------------------------- cancel / rerun


async def request_cancel(rw: AsyncEngine, owner: str, run_id: str) -> None:
    """Cancel a queued run at once; flag a running one (the runner stops between batches)."""

    async with rw.begin() as conn:
        row = (
            (
                await conn.execute(
                    text(
                        "SELECT status FROM app.runs WHERE id = CAST(:id AS uuid) "
                        "AND owner_uid = :owner FOR UPDATE"
                    ),
                    {"id": run_id, "owner": owner},
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            raise RunNotFoundError(run_id)
        current = str(row["status"])
        if current == "queued":
            await conn.execute(
                text(
                    "UPDATE app.runs SET status = 'cancelled', cancel_requested = true, "
                    "timing = timing || jsonb_build_object('finished_at', now()) "
                    "WHERE id = CAST(:id AS uuid)"
                ),
                {"id": run_id},
            )
        elif current == "running":
            await conn.execute(
                text("UPDATE app.runs SET cancel_requested = true WHERE id = CAST(:id AS uuid)"),
                {"id": run_id},
            )
        else:
            raise RunNotCancellableError(run_id, current)


def check_rerunnable(run: dict[str, Any]) -> None:
    if run["status"] in ("queued", "running"):
        raise RunNotFinishedError(str(run["id"]), str(run["status"]))


def require_ids(run_id: str, ids: list[str]) -> list[str]:
    if not ids:
        raise NothingToRerunError(run_id)
    return ids


# --------------------------------------------------------------------------- runner side
#
# A run is planned by the runner that claims it: in ONE transaction its
# positions are numbered (``seq``, the order of the results), split into tasks
# (one product kind per task, ``task_size`` positions each) and the run is set
# ``running``. Any runner then claims tasks (``FOR UPDATE SKIP LOCKED``), so
# several runners share one run. The runner that finishes the last task (or
# the sweep, for a cancelled run) finalises the run.

_TASK_COLUMNS: Final[str] = (
    "t.id::text AS task_id, t.run_id::text AS run_id, t.task_no, t.product_kind, "
    "t.position_ids, t.seqs, t.attempts AS task_attempts, "
    "r.owner_uid, r.book_id::text AS book_id, r.market_snapshot_id::text AS market_snapshot_id, "
    "r.as_of, r.config, r.kind AS run_kind, r.pin, r.sensitivity"
)


async def plan_next_run(
    rw: AsyncEngine,
    runner_id: str,
    *,
    batch_kinds: Sequence[str],
    task_batches: int,
    per_trade_task: int,
    batch_caps: dict[str, int] | None = None,
    heavy_kinds: Sequence[str] = (),
) -> dict[str, Any] | None:
    """Claim the oldest queued run and split it into tasks; ``None`` when none is queued.

    A task of a batch product holds ``task_batches`` x the run's
    ``batch_size`` positions; a task of a per-trade product
    ``per_trade_task``; ``batch_caps`` lowers the batch size of expensive
    products. Tasks of ``heavy_kinds`` come first, then the largest. Positions
    already holding a result are left out.
    """

    async with rw.begin() as conn:
        run = (
            (
                await conn.execute(
                    text(
                        "SELECT id::text AS id, owner_uid, book_id::text AS book_id, config, "
                        "position_ids FROM app.runs WHERE status = 'queued' "
                        "ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED"
                    )
                )
            )
            .mappings()
            .one_or_none()
        )
        if run is None:
            return None
        config = run["config"] or {}
        pids = run["position_ids"]
        batch_size = int(config.get("batch_size") or 250)
        caps = batch_caps or {}
        sizes = json.dumps(
            {
                k: max(1, min(batch_size, caps.get(k, batch_size)) * task_batches)
                for k in batch_kinds
            }
        )
        tasks = (
            (
                await conn.execute(
                    text(
                        BOOK_SCOPE_CTE  # noqa: S608 -- fixed SQL text, values are binds
                        + ", pos AS ("
                        "  SELECT p.id, p.product_kind, (row_number() OVER ("
                        "    ORDER BY scope.depth, p.book_id, p.created_at, p.id) - 1)::int AS seq "
                        "  FROM app.positions AS p JOIN scope ON scope.id = p.book_id "
                        "  WHERE p.owner_uid = :owner AND p.deleted_at IS NULL "
                        "  AND (CAST(:products AS text[]) IS NULL "
                        "    OR p.product_kind = ANY(CAST(:products AS text[]))) "
                        "  AND (CAST(:pids AS uuid[]) IS NULL OR p.id = ANY(CAST(:pids AS uuid[])))"
                        "), todo AS ("
                        "  SELECT pos.*, (row_number() OVER (PARTITION BY pos.product_kind "
                        "    ORDER BY pos.seq) - 1) / coalesce((CAST(:sizes AS jsonb) "
                        "    ->> pos.product_kind)::int, :default_size) AS chunk "
                        "  FROM pos WHERE NOT EXISTS (SELECT 1 FROM app.run_results AS rr "
                        "    WHERE rr.run_id = CAST(:run_id AS uuid) AND rr.position_id = pos.id)"
                        "), ins AS ("
                        "  INSERT INTO app.run_tasks "
                        "    (run_id, task_no, product_kind, position_ids, seqs) "
                        "  SELECT CAST(:run_id AS uuid), "
                        "    (row_number() OVER (ORDER BY "
                        "      product_kind = ANY(CAST(:heavy AS text[])) "
                        "      DESC, count(*) DESC, min(seq)))::int, product_kind, "
                        "    array_agg(id ORDER BY seq), array_agg(seq ORDER BY seq) "
                        "  FROM todo GROUP BY product_kind, chunk RETURNING 1"
                        ") SELECT (SELECT count(*) FROM pos) AS total, "
                        "(SELECT count(*) FROM ins) AS n"
                    ),
                    {
                        "run_id": run["id"],
                        "book_id": run["book_id"],
                        "owner": run["owner_uid"],
                        "sub": bool(config.get("include_sub_books", True)),
                        "products": config.get("products") or None,
                        "pids": [str(p) for p in pids] if pids is not None else None,
                        "sizes": sizes,
                        "default_size": max(1, per_trade_task),
                        "heavy": list(heavy_kinds),
                    },
                )
            )
            .mappings()
            .one()
        )
        await conn.execute(
            text(
                "UPDATE app.runs SET status = 'running', claimed_by = :runner, "
                "heartbeat_at = now(), attempts = attempts + 1, "
                "progress = progress || jsonb_build_object('total', CAST(:total AS int)) "
                "  || CASE WHEN progress ? 'scenarios' THEN jsonb_build_object('scenario_total', "
                "    CAST(:total AS int) * (progress->>'scenarios')::int) ELSE '{}'::jsonb END, "
                "timing = timing || jsonb_build_object('started_at', "
                "  coalesce(timing->'started_at', to_jsonb(now()))) "
                "WHERE id = CAST(:id AS uuid)"
            ),
            {"runner": runner_id, "total": int(tasks["total"]), "id": run["id"]},
        )
    return {"id": run["id"], "total": int(tasks["total"]), "tasks": int(tasks["n"])}


async def claim_task(rw: AsyncEngine, runner_id: str) -> dict[str, Any] | None:
    """Claim the next queued task of a running, not cancelled run (oldest run first)."""

    async with rw.begin() as conn:
        row = (
            (
                await conn.execute(
                    text(
                        "WITH next AS (SELECT t.id FROM app.run_tasks AS t "  # noqa: S608
                        "  JOIN app.runs AS r ON r.id = t.run_id "
                        "  WHERE t.status = 'queued' AND r.status = 'running' "
                        "  AND NOT r.cancel_requested "
                        "  ORDER BY r.created_at, t.task_no LIMIT 1 FOR UPDATE OF t SKIP LOCKED) "
                        "UPDATE app.run_tasks AS t SET status = 'running', claimed_by = :runner, "
                        "heartbeat_at = now(), started_at = coalesce(t.started_at, now()), "
                        "attempts = t.attempts + 1 FROM next, app.runs AS r "
                        f"WHERE t.id = next.id AND r.id = t.run_id RETURNING {_TASK_COLUMNS}"
                    ),
                    {"runner": runner_id},
                )
            )
            .mappings()
            .one_or_none()
        )
    if row is None:
        return None
    task = dict(row)
    task["position_ids"] = [str(p) for p in task["position_ids"]]
    task["seqs"] = list(task["seqs"])
    return task


async def task_heartbeat(rw: AsyncEngine, task_id: str, runner_id: str) -> bool | None:
    """Touch the task and its run; returns ``cancel_requested`` (``None``: no longer ours)."""

    async with rw.begin() as conn:
        row = (
            (
                await conn.execute(
                    text(
                        "WITH t AS (UPDATE app.run_tasks SET heartbeat_at = now() "
                        "  WHERE id = CAST(:id AS uuid) AND claimed_by = :runner "
                        "  AND status = 'running' RETURNING run_id) "
                        "UPDATE app.runs AS r SET heartbeat_at = now() FROM t "
                        "WHERE r.id = t.run_id RETURNING r.cancel_requested"
                    ),
                    {"id": task_id, "runner": runner_id},
                )
            )
            .mappings()
            .one_or_none()
        )
    return bool(row["cancel_requested"]) if row is not None else None


async def finish_task(
    rw: AsyncEngine,
    task_id: str,
    *,
    status: str,
    stats: dict[str, Any],
    error: dict[str, Any] | None = None,
) -> None:
    async with rw.begin() as conn:
        await conn.execute(
            text(
                "UPDATE app.run_tasks SET status = :status, finished_at = now(), "
                "stats = CAST(:stats AS jsonb), error = CAST(:error AS jsonb) "
                "WHERE id = CAST(:id AS uuid)"
            ),
            {
                "id": task_id,
                "status": status,
                "stats": json.dumps(stats, default=str),
                "error": json.dumps(error, default=str) if error is not None else None,
            },
        )


async def refresh_progress(rw: AsyncEngine, run_id: str) -> None:
    """Recount the run's progress from its results (safe with several runners)."""

    async with rw.begin() as conn:
        await conn.execute(
            text(
                "UPDATE app.runs AS r SET heartbeat_at = now(), progress = r.progress || "
                "jsonb_build_object("
                "  'total', coalesce((r.progress->>'total')::int, 0), "
                "  'done', c.done, 'priced', c.priced, 'refused', c.refused, 'failed', c.failed, "
                "  'timed_out', c.timed_out) "
                "FROM (SELECT count(*) AS done, "
                "  count(*) FILTER (WHERE status = 'priced') AS priced, "
                "  count(*) FILTER (WHERE status = 'refused') AS refused, "
                "  count(*) FILTER (WHERE status = 'failed') AS failed, "
                "  count(*) FILTER (WHERE status = 'timed_out') AS timed_out "
                "  FROM app.run_results WHERE run_id = CAST(:id AS uuid)) AS c "
                "WHERE r.id = CAST(:id AS uuid)"
            ),
            {"id": run_id},
        )


def merge_sensitivity(have: dict[str, Any] | None, new: dict[str, Any]) -> dict[str, Any]:
    """Sum two tasks' sensitivity stats (timings and per-scenario counts)."""

    out: dict[str, Any] = dict(have or {})
    for key, value in new.items():
        if key == "unsupported" and isinstance(value, dict):
            merged_u = dict(out.get("unsupported") or {})
            for k, n in value.items():
                merged_u[k] = int(merged_u.get(k) or 0) + int(n or 0)
            out["unsupported"] = merged_u
        elif key == "scenarios" and isinstance(value, dict):
            merged = dict(out.get("scenarios") or {})
            for idx, item in value.items():
                cur = dict(merged.get(idx) or {})
                cur["trades"] = int(cur.get("trades") or 0) + int(item.get("trades") or 0)
                cur["failed_trades"] = int(cur.get("failed_trades") or 0) + int(
                    item.get("failed_trades") or 0
                )
                methods = set(cur.get("methods") or []) | set(item.get("methods") or [])
                cur["methods"] = sorted(methods)
                if item.get("code") and not cur.get("code"):
                    cur["code"] = item["code"]
                    cur["message"] = item.get("message")
                merged[idx] = cur
            out["scenarios"] = merged
        elif isinstance(value, bool):
            out[key] = bool(out.get(key, value)) and value
        elif isinstance(value, int | float):
            out[key] = round(float(out.get(key) or 0.0) + float(value), 3)
    return out


def _sum_stats(tasks: Sequence[dict[str, Any]]) -> dict[str, Any]:  # noqa: PLR0912
    by_product: dict[str, dict[str, Any]] = {}
    runners: set[str] = set()
    engine_requests = 0
    engine_ms = 0.0
    rss = 0.0
    for task in tasks:
        stats = task.get("stats") or {}
        engine_requests += int(stats.get("engine_requests") or 0)
        engine_ms += float(stats.get("engine_ms") or 0.0)
        rss = max(rss, float(stats.get("runner_max_rss_mb") or 0.0))
        if stats.get("runner"):
            runners.add(str(stats["runner"]))
        kind = str(task["product_kind"])
        agg = by_product.setdefault(
            kind,
            {
                "path": stats.get("path"),
                "trades": 0,
                "tasks": 0,
                "markets": 0,
                "batches": 0,
                "splits": 0,
                "engine_requests": 0,
                "backpressure": 0,
                "preflight_refused": 0,
                "preflight_probes": 0,
                "preflight_overruled": 0,
                "task_wall_ms": 0.0,
            },
        )
        agg["tasks"] += 1
        for key in (
            "trades",
            "markets",
            "batches",
            "splits",
            "engine_requests",
            "backpressure",
            "preflight_refused",
            "preflight_probes",
            "preflight_overruled",
        ):
            agg[key] += int(stats.get(key) or 0)
        agg["task_wall_ms"] = round(agg["task_wall_ms"] + float(stats.get("wall_ms") or 0.0), 1)
        agg["groups"] = int(agg.get("groups") or 0) + int(stats.get("groups") or 0)
        for key in ("chunking", "workers", "cost_request_ms", "cost_trade_ms"):
            if stats.get(key) is not None:
                agg[key] = stats[key]
        requests = stats.get("requests")
        if isinstance(requests, dict):
            have = agg.get("requests") or {}
            agg["requests"] = {
                "count": int(have.get("count") or 0) + int(requests.get("count") or 0),
                "trades": int(have.get("trades") or 0) + int(requests.get("trades") or 0),
                "min_trades": min(
                    int(have.get("min_trades") or 10**9), int(requests.get("min_trades") or 0)
                ),
                "max_trades": max(
                    int(have.get("max_trades") or 0), int(requests.get("max_trades") or 0)
                ),
                "engine_ms": round(
                    float(have.get("engine_ms") or 0.0) + float(requests.get("engine_ms") or 0.0),
                    1,
                ),
                "max_ms": max(
                    float(have.get("max_ms") or 0.0), float(requests.get("max_ms") or 0.0)
                ),
            }
    blocks: dict[str, Any] | None = None
    sensitivity: dict[str, Any] | None = None
    for task in tasks:
        stats = task.get("stats") or {}
        b = stats.get("blocks")
        if isinstance(b, dict):
            if blocks is None:
                blocks = {"mode": b.get("mode")}
            for key, value in b.items():
                if key == "mode" or value is None:
                    continue
                if key == "failures" and isinstance(value, dict):
                    kind = str(task["product_kind"])
                    per = blocks.setdefault("failures", {}).setdefault(kind, {})
                    for code, item in value.items():
                        cur = per.setdefault(
                            code, {"count": 0, "message": item.get("message"), "trades": []}
                        )
                        cur["count"] += int(item.get("count") or 0)
                        cur["trades"] = (cur["trades"] + list(item.get("trades") or []))[:5000]
                    continue
                if key == "request_bytes_max":
                    blocks[key] = max(int(blocks.get(key) or 0), int(value))
                elif isinstance(value, int | float):
                    blocks[key] = round(blocks.get(key, 0) + value, 3)
        sens = stats.get("sensitivity")
        if isinstance(sens, dict):
            sensitivity = merge_sensitivity(sensitivity, sens)
    return {
        "blocks": blocks,
        "sensitivity": sensitivity,
        "concurrency": merge_concurrency(
            [dict((t.get("stats") or {}).get("concurrency") or {}) for t in tasks]
        ),
        "engine_requests": engine_requests,
        "engine_ms": round(engine_ms, 1),
        "runner_max_rss_mb": rss or None,
        "runners": sorted(runners),
        "by_product": by_product,
    }


async def maybe_finalize(rw: AsyncEngine, run_id: str) -> str | None:
    """Finish the run when no task is left (returns the final status, else ``None``).

    A cancelled run's queued tasks are cancelled first; the run finishes once
    its running tasks have stopped. Serialised on the run row.
    """

    async with rw.begin() as conn:
        run = (
            (
                await conn.execute(
                    text(
                        "SELECT kind, status, cancel_requested, progress, timing, manifest "
                        "FROM app.runs WHERE id = CAST(:id AS uuid) FOR UPDATE"
                    ),
                    {"id": run_id},
                )
            )
            .mappings()
            .one_or_none()
        )
        if run is None or run["status"] != "running":
            return None
        if run["cancel_requested"]:
            await conn.execute(
                text(
                    "UPDATE app.run_tasks SET status = 'cancelled', finished_at = now() "
                    "WHERE run_id = CAST(:id AS uuid) AND status = 'queued'"
                ),
                {"id": run_id},
            )
        tasks = [
            dict(t)
            for t in (
                await conn.execute(
                    text(
                        "SELECT product_kind, status, stats, error FROM app.run_tasks "
                        "WHERE run_id = CAST(:id AS uuid)"
                    ),
                    {"id": run_id},
                )
            )
            .mappings()
            .all()
        ]
        if any(t["status"] in ("queued", "running") for t in tasks):
            return None
        counts = (
            (
                await conn.execute(
                    text(
                        "SELECT count(*) AS done, "
                        "count(*) FILTER (WHERE status = 'priced') AS priced, "
                        "count(*) FILTER (WHERE status = 'refused') AS refused, "
                        "count(*) FILTER (WHERE status = 'failed') AS failed, "
                        "count(*) FILTER (WHERE status = 'timed_out') AS timed_out "
                        "FROM app.run_results WHERE run_id = CAST(:id AS uuid)"
                    ),
                    {"id": run_id},
                )
            )
            .mappings()
            .one()
        )
        failed_tasks = [t for t in tasks if t["status"] == "failed"]
        if run["cancel_requested"]:
            final = "cancelled"
        elif failed_tasks:
            final = "failed"
        else:
            final = "done"
        summed = _sum_stats(tasks)
        done = int(counts["done"])
        if run["kind"] == "block_build":
            # No result rows: the trades the tasks went through.
            done = sum(int((t.get("stats") or {}).get("trades") or 0) for t in tasks)
        progress = {
            **(run["progress"] or {}),
            "total": int((run["progress"] or {}).get("total") or 0),
            "done": done,
            "priced": int(counts["priced"]),
            "refused": int(counts["refused"]),
            "failed": int(counts["failed"]),
            "timed_out": int(counts["timed_out"]),
        }
        if final == "done" and "scenario_total" in progress:
            # Every scenario pass ran (positions refused at the base count as done).
            progress["scenario_done"] = int(progress["scenario_total"] or 0)
        error = None
        if failed_tasks:
            first = failed_tasks[0].get("error") or {}
            error = {
                "code": first.get("code") or "run_task_failed",
                "message": first.get("message") or "A part of the run failed.",
                "failed_tasks": len(failed_tasks),
            }
        manifest = {
            "per_trade_products": sorted(
                k for k, v in summed["by_product"].items() if v.get("path") == "per_trade"
            ),
            "batch_products": sorted(
                k for k, v in summed["by_product"].items() if v.get("path") == "batch"
            ),
            "tasks": len(tasks),
        }
        await conn.execute(
            text(
                "UPDATE app.runs SET status = :status, progress = CAST(:progress AS jsonb), "
                "error = CAST(:error AS jsonb), manifest = manifest || CAST(:manifest AS jsonb), "
                "timing = timing || CAST(:timing AS jsonb) || jsonb_build_object("
                "  'finished_at', now(), "
                "  'wall_ms', round((extract(epoch FROM now() - "
                "    (timing->>'started_at')::timestamptz) * 1000)::numeric, 1), "
                "  'trades_per_s', CASE WHEN now() > (timing->>'started_at')::timestamptz "
                "    THEN round((CAST(:done AS int) / extract(epoch FROM now() - "
                "      (timing->>'started_at')::timestamptz))::numeric, 1) END) "
                "WHERE id = CAST(:id AS uuid)"
            ),
            {
                "id": run_id,
                "status": final,
                "progress": json.dumps(progress),
                "error": json.dumps(error) if error is not None else None,
                "manifest": json.dumps(manifest),
                "timing": json.dumps(summed, default=str),
                "done": progress["done"],
            },
        )
    return final


async def write_sensitivities(rw: AsyncEngine, rows: Sequence[dict[str, Any]]) -> None:
    """Upsert a task's per-position scenario arrays (``app.run_sensitivities``)."""

    sql = text(
        "INSERT INTO app.run_sensitivities (run_id, position_id, book_id, product_kind, "
        "trade_id, trade_name, currency, scenarios, npvs, deltas, errors) VALUES ("
        "CAST(:run_id AS uuid), CAST(:position_id AS uuid), CAST(:book_id AS uuid), "
        ":product_kind, CAST(:trade_id AS uuid), :trade_name, :currency, "
        "CAST(:scenarios AS int[]), CAST(:npvs AS float8[]), CAST(:deltas AS float8[]), "
        "CAST(:errors AS jsonb)) ON CONFLICT (run_id, position_id) DO UPDATE SET "
        "scenarios = EXCLUDED.scenarios, npvs = EXCLUDED.npvs, deltas = EXCLUDED.deltas, "
        "errors = EXCLUDED.errors"
    )
    params = [{**r, "errors": json.dumps(r["errors"]) if r.get("errors") else None} for r in rows]
    async with rw.begin() as conn:
        for i in range(0, len(params), 2000):
            await conn.execute(sql, params[i : i + 2000])


async def add_scenario_done(rw: AsyncEngine, run_id: str, count: int) -> None:
    """A sensitivity run: ``count`` more position x scenario valuations done.

    Capped at ``scenario_total`` (a re-queued task may count a pass twice).
    """

    async with rw.begin() as conn:
        await conn.execute(
            text(
                "UPDATE app.runs SET heartbeat_at = now(), progress = progress || "
                "jsonb_build_object('scenario_done', LEAST("
                "  coalesce((progress->>'scenario_total')::int, 0), "
                "  coalesce((progress->>'scenario_done')::int, 0) + :n)) "
                "WHERE id = CAST(:id AS uuid)"
            ),
            {"id": run_id, "n": count},
        )


async def add_progress_done(rw: AsyncEngine, run_id: str, count: int) -> None:
    """A run without result rows (``block_build``): count ``count`` more trades done."""

    async with rw.begin() as conn:
        await conn.execute(
            text(
                "UPDATE app.runs SET heartbeat_at = now(), progress = progress || "
                "jsonb_build_object('done', coalesce((progress->>'done')::int, 0) + :n) "
                "WHERE id = CAST(:id AS uuid)"
            ),
            {"id": run_id, "n": count},
        )


async def finish_run_now(
    rw: AsyncEngine, run_id: str, *, status: str, error: dict[str, Any] | None
) -> None:
    """End a run without tasks (nothing to price, or the run cannot start)."""

    async with rw.begin() as conn:
        await conn.execute(
            text(
                "UPDATE app.run_tasks SET status = 'cancelled', finished_at = now() "
                "WHERE run_id = CAST(:id AS uuid) AND status = 'queued'"
            ),
            {"id": run_id},
        )
        await conn.execute(
            text(
                "UPDATE app.runs SET status = :status, error = CAST(:error AS jsonb), "
                "timing = timing || jsonb_build_object('finished_at', now(), 'wall_ms', "
                "  round((extract(epoch FROM now() - coalesce((timing->>'started_at')"
                "  ::timestamptz, now())) * 1000)::numeric, 1)) "
                "WHERE id = CAST(:id AS uuid) AND status IN ('queued', 'running')"
            ),
            {
                "id": run_id,
                "status": status,
                "error": json.dumps(error) if error is not None else None,
            },
        )


async def recover_stale(rw: AsyncEngine, stale_after_s: float) -> tuple[list[str], list[str]]:
    """Re-queue tasks whose runner stopped heart-beating (once); fail the twice-stale ones.

    Returns ``(re-queued task ids, failed task ids)``. Also re-queues a
    ``running`` run left without any task (planning never committed: cannot
    happen with the one-transaction plan, kept as a guard).
    """

    async with rw.begin() as conn:
        requeued = (
            await conn.execute(
                text(
                    "UPDATE app.run_tasks SET status = 'queued', claimed_by = NULL "
                    "WHERE status = 'running' AND attempts < 2 AND "
                    "heartbeat_at < now() - make_interval(secs => :stale) RETURNING id::text"
                ),
                {"stale": stale_after_s},
            )
        ).all()
        failed = (
            await conn.execute(
                text(
                    "UPDATE app.run_tasks SET status = 'failed', finished_at = now(), "
                    "error = jsonb_build_object('code', 'run_stale', 'message', "
                    "  'The runner holding this part of the run stopped twice; it was not "
                    "re-queued again.') "
                    "WHERE status = 'running' AND attempts >= 2 AND "
                    "heartbeat_at < now() - make_interval(secs => :stale) RETURNING id::text"
                ),
                {"stale": stale_after_s},
            )
        ).all()
        if requeued:
            await conn.execute(
                text(
                    "UPDATE app.runs AS r SET timing = r.timing || "
                    "  jsonb_build_object('requeued_at', now()) "
                    "FROM app.run_tasks AS t WHERE t.run_id = r.id AND t.id::text = ANY(:ids)"
                ),
                {"ids": [str(x[0]) for x in requeued]},
            )
    return [str(r[0]) for r in requeued], [str(r[0]) for r in failed]


async def runs_to_sweep(ro: AsyncEngine) -> list[str]:
    """Running runs with no queued or running task left (to finalise)."""

    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT r.id::text FROM app.runs AS r WHERE r.status = 'running' "
                    "AND NOT EXISTS (SELECT 1 FROM app.run_tasks AS t WHERE t.run_id = r.id "
                    "  AND t.status = 'running') "
                    "AND (r.cancel_requested OR NOT EXISTS (SELECT 1 FROM app.run_tasks AS t "
                    "  WHERE t.run_id = r.id AND t.status = 'queued'))"
                )
            )
        ).all()
    return [str(r[0]) for r in rows]


async def any_active_run(ro: AsyncEngine) -> bool:
    async with ro.connect() as conn:
        return bool(
            (
                await conn.execute(
                    text(
                        "SELECT exists(SELECT 1 FROM app.runs "
                        "WHERE status IN ('queued', 'running'))"
                    )
                )
            ).scalar()
        )


async def done_position_ids(ro: AsyncEngine, run_id: str, position_ids: Sequence[str]) -> set[str]:
    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT position_id::text FROM app.run_results "
                    "WHERE run_id = CAST(:id AS uuid) AND position_id = ANY(CAST(:pids AS uuid[]))"
                ),
                {"id": run_id, "pids": list(position_ids)},
            )
        ).all()
    return {str(r[0]) for r in rows}


async def sensitivity_redo_ids(
    ro: AsyncEngine, run_id: str, position_ids: Sequence[str]
) -> dict[str, tuple[float, str | None]]:
    """A sensitivity run's positions whose base result is stored as priced but whose
    scenario row (``app.run_sensitivities``) is not: ``{position id: (npv, currency)}``.

    Their deltas are written at the end of the task, so a task re-queued after its
    runner died between the base valuation and that write must price their
    scenarios again (the stored base result is kept).
    """

    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT rr.position_id::text, rr.npv, rr.currency FROM app.run_results AS rr "
                    "WHERE rr.run_id = CAST(:id AS uuid) "
                    "AND rr.position_id = ANY(CAST(:pids AS uuid[])) "
                    "AND rr.status = 'priced' AND rr.npv IS NOT NULL AND NOT EXISTS ("
                    "SELECT 1 FROM app.run_sensitivities AS rs WHERE rs.run_id = rr.run_id "
                    "AND rs.position_id = rr.position_id)"
                ),
                {"id": run_id, "pids": list(position_ids)},
            )
        ).all()
    return {str(r[0]): (float(r[1]), r[2]) for r in rows}


_RESULT_RECORD: Final[str] = (
    "r(run_id uuid, position_id uuid, seq int, book_id uuid, product_kind text, trade_id uuid, "
    "priced_trade_id uuid, trade_name text, quantity double precision, status text, "
    "npv double precision, currency text, position_npv double precision, "
    "npv_reporting double precision, reporting_currency text, fx_rate double precision, "
    "fx_missing boolean, measures jsonb, flows jsonb, pricing_history_id uuid, error jsonb, "
    "batch_size int)"
)
_RESULT_COLS: Final[str] = (
    "run_id, position_id, seq, book_id, product_kind, trade_id, priced_trade_id, trade_name, "
    "quantity, status, npv, currency, position_npv, npv_reporting, reporting_currency, fx_rate, "
    "fx_missing, measures, flows, pricing_history_id, error, batch_size"
)

_HISTORY_RECORD: Final[str] = (
    "h(id uuid, owner_uid text, product_kind text, product_id uuid, as_of date, request jsonb, "
    "response jsonb, market_snapshot_id uuid, run_id uuid)"
)


def _finite(value: Any) -> Any:  # noqa: ANN401 -- JSON value
    """JSON has no NaN / inf: write them as null."""

    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def _dumps(rows: Sequence[dict[str, Any]]) -> str:
    try:
        return json.dumps(rows, default=str, allow_nan=False)
    except ValueError:
        pass  # a NaN / inf somewhere: scrub (rare) and retry

    def clean(obj: Any) -> Any:  # noqa: ANN401
        if isinstance(obj, dict):
            return {k: clean(v) for k, v in obj.items()}
        if isinstance(obj, list):
            return [clean(v) for v in obj]
        return _finite(obj)

    return json.dumps([clean(r) for r in rows], default=str, allow_nan=False)


async def write_batch(
    rw: AsyncEngine,
    *,
    results: Sequence[dict[str, Any]],
    history: Sequence[dict[str, Any]],
) -> None:
    """Insert history rows and result rows in one transaction (``jsonb_to_recordset``)."""

    async with rw.begin() as conn:
        if history:
            await conn.execute(
                text(
                    "INSERT INTO app.pricing_history (id, owner_uid, product_kind, product_id, "  # noqa: S608
                    "as_of, request, response, trade_entity_type, trade_entity_id, "
                    "trade_version, market_snapshot_id, run_id) "
                    "SELECT h.id, h.owner_uid, h.product_kind, h.product_id, h.as_of, h.request, "
                    "h.response, h.product_kind, h.product_id, "
                    "(SELECT max(v.version_no) FROM app.entity_versions AS v "
                    " WHERE v.entity_type = h.product_kind AND v.entity_id = h.product_id "
                    " AND v.owner_uid = h.owner_uid), h.market_snapshot_id, h.run_id "
                    f"FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS {_HISTORY_RECORD}"
                ),
                {"rows": _dumps(history)},
            )
        if results:
            await conn.execute(
                text(
                    f"INSERT INTO app.run_results ({_RESULT_COLS}) "  # noqa: S608
                    f"SELECT {_RESULT_COLS} FROM jsonb_to_recordset(CAST(:rows AS jsonb)) "
                    f"AS {_RESULT_RECORD} ON CONFLICT (run_id, position_id) DO NOTHING"
                ),
                {"rows": _dumps(results)},
            )


# --------------------------------------------------------------------------- blocks, sensitivities


async def pinned_curves(
    ro: AsyncEngine, snapshot_id: str, curve_ids: Sequence[str]
) -> list[dict[str, Any]]:
    """The curves ``curve_ids`` at the versions the snapshot pins.

    Rows: ``id, name, currency, points``, sorted by name.
    """

    from quantra_orchestrator.portfolio.pinning import rewrite_pinned  # noqa: PLC0415

    if not curve_ids:
        return []
    sql, _t = rewrite_pinned(
        "SELECT c.id::text AS id, c.name, c.currency, c.points FROM app.curves AS c "
        "WHERE c.id = ANY(CAST(:ids AS uuid[]))",
        snapshot_id,
    )
    async with ro.connect() as conn:
        rows = (await conn.execute(text(sql), {"ids": list(curve_ids)})).mappings().all()
    return sorted((dict(r) for r in rows), key=lambda r: (str(r["name"]), str(r["id"])))


async def last_block_build(ro: AsyncEngine, owner: str, book_id: str) -> dict[str, Any] | None:
    """The book's latest finished ``block_build`` run (id, snapshot, finished, failures)."""

    async with ro.connect() as conn:
        row = (
            (
                await conn.execute(
                    text(
                        "SELECT id::text AS id, market_snapshot_id::text AS snapshot_id, "
                        "timing->'blocks'->'failures' AS failures, "
                        "(timing->>'finished_at') AS finished_at FROM app.runs "
                        "WHERE owner_uid = :owner AND book_id = CAST(:book AS uuid) "
                        "AND kind = 'block_build' AND status = 'done' "
                        "ORDER BY created_at DESC LIMIT 1"
                    ),
                    {"owner": owner, "book": book_id},
                )
            )
            .mappings()
            .one_or_none()
        )
    return dict(row) if row is not None else None


async def block_status(
    ro: AsyncEngine,
    owner: str,
    book_id: str,
    *,
    include_sub_books: bool,
    schema_key: str,
    failures: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Per product kind: trades, current / stale / missing / cannot-build, bytes, last built.

    ``failures`` (kind -> code -> {count, message, trades}): the trades the book's last
    block build could not build; those without a current block count as ``cannot_build``.
    """

    async with ro.connect() as conn:
        kinds = [
            str(r[0])
            for r in (
                await conn.execute(
                    text(
                        BOOK_SCOPE_CTE  # noqa: S608 -- fixed SQL text, values are binds
                        + "SELECT DISTINCT p.product_kind FROM app.positions AS p "
                        "JOIN scope ON scope.id = p.book_id "
                        "WHERE p.owner_uid = :owner AND p.deleted_at IS NULL"
                    ),
                    {"book_id": book_id, "owner": owner, "sub": include_sub_books},
                )
            ).all()
        ]
        out: list[dict[str, Any]] = []
        for kind in sorted(kinds):
            if kind not in PRODUCT_KINDS:
                continue
            row = (  # kind is one of PRODUCT_KINDS (fixed table names)
                (
                    await conn.execute(
                        text(
                            BOOK_SCOPE_CTE  # noqa: S608 -- kind is one of PRODUCT_KINDS
                            + ", pos AS (SELECT DISTINCT p.trade_id FROM app.positions AS p "  # noqa: S608
                            "  JOIN scope ON scope.id = p.book_id "
                            "  WHERE p.owner_uid = :owner AND p.deleted_at IS NULL "
                            "  AND p.product_kind = :kind) "
                            "SELECT count(*) AS trades, "
                            "count(*) FILTER (WHERE cur.n > 0) AS current, "
                            "count(*) FILTER (WHERE cur.n = 0 AND anyb.n > 0 "
                            "  AND NOT r.id = ANY(CAST(:failed AS uuid[]))) AS stale, "
                            "count(*) FILTER (WHERE anyb.n = 0 "
                            "  AND NOT r.id = ANY(CAST(:failed AS uuid[]))) AS missing, "
                            "count(*) FILTER (WHERE cur.n = 0 "
                            "  AND r.id = ANY(CAST(:failed AS uuid[]))) AS cannot_build, "
                            "coalesce(sum(cur.bytes), 0) AS bytes, max(cur.built) AS last_built "
                            f"FROM pos JOIN app.{kind} AS r ON r.id = pos.trade_id "
                            "AND r.owner_uid = :owner AND r.deleted_at IS NULL "
                            f"LEFT JOIN app.{kind} AS pr "
                            "ON pr.id = coalesce(r.priced_row_id, r.id) "
                            "AND pr.owner_uid = :owner AND pr.deleted_at IS NULL "
                            "LEFT JOIN LATERAL (SELECT count(*) AS n, "
                            "  sum(length(b.block)) AS bytes, "
                            "  max(b.built_at) AS built FROM app.trade_blocks AS b "
                            "  WHERE b.owner_uid = :owner AND b.trade_id = r.id "
                            "  AND b.schema_key = :schema AND b.record_updated_at = r.updated_at "
                            "  AND b.priced_id = pr.id AND b.priced_updated_at = pr.updated_at"
                            ") AS cur ON true "
                            "LEFT JOIN LATERAL (SELECT count(*) AS n FROM app.trade_blocks AS b "
                            "  WHERE b.owner_uid = :owner AND b.trade_id = r.id) AS anyb ON true"
                        ),
                        {
                            "book_id": book_id,
                            "owner": owner,
                            "sub": include_sub_books,
                            "kind": kind,
                            "schema": schema_key,
                            "failed": sorted(
                                {
                                    t
                                    for f in (failures or {}).get(kind, {}).values()
                                    for t in f.get("trades") or []
                                }
                            ),
                        },
                    )
                )
                .mappings()
                .one()
            )
            reasons = [
                {"code": code, "count": int(f.get("count") or 0), "message": f.get("message")}
                for code, f in sorted(((failures or {}).get(kind) or {}).items())
            ]
            out.append({"product_kind": kind, **dict(row), "reasons": reasons})
    return out


_SENS_GROUPS: Final[dict[str, tuple[str, str]]] = {
    # group_by -> (key expression, name expression) over u (unnested rows) + scenarios s
    "sub_book": ("u.book_id::text", "max(b.name)"),
    "product": ("u.product_kind", "u.product_kind"),
    "currency": ("u.currency", "u.currency"),
}
SENS_SORT_KEYS: Final[tuple[str, ...]] = ("delta", "abs_delta", "trades", "name", "currency")


def sens_order(sort: str | None, default: str) -> str:
    raw = sort or default
    desc = raw.startswith("-")
    key = raw.removeprefix("-")
    if key not in SENS_SORT_KEYS:
        raise ValueError(key)
    col = {
        "delta": "delta",
        "abs_delta": "abs(delta)",
        "trades": "trades",
        "name": "name",
        "currency": "currency",
    }[key]
    return f"{col} {'DESC' if desc else 'ASC'} NULLS LAST"


async def sensitivity_rows(
    ro: AsyncEngine,
    run_id: str,
    *,
    group_by: str,
    scenarios: Sequence[dict[str, Any]],
    curve_id: str | None,
    q: str | None,
    sort: str | None,
    limit: int,
    offset: int,
    trade_id: str | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """Aggregated deltas of a sensitivity run (one SQL over the unnested arrays)."""

    scen_json = json.dumps(
        [
            {
                "scenario": int(s["scenario"]),
                "curve_id": str(s["curve_id"]),
                "curve_name": s.get("curve_name"),
                "quote_index": s.get("quote_index"),
                "pillar": s.get("pillar"),
                "quote_label": s.get("quote_label"),
            }
            for s in scenarios
        ]
    )
    base = (
        "WITH s AS (SELECT * FROM jsonb_to_recordset(CAST(:scen AS jsonb)) AS x(scenario int, "
        "curve_id text, curve_name text, quote_index int, pillar text, quote_label text)), "
        "u AS (SELECT rs.position_id, rs.book_id, rs.product_kind, rs.trade_id, rs.trade_name, "
        "rs.currency, x.scenario, x.delta FROM app.run_sensitivities AS rs, "
        "unnest(rs.scenarios, rs.deltas) AS x(scenario, delta) "
        "WHERE rs.run_id = CAST(:run_id AS uuid)) "
    )
    where = [
        "(CAST(:curve AS text) IS NULL OR s.curve_id = CAST(:curve AS text))",
        "(CAST(:trade AS uuid) IS NULL OR u.trade_id = CAST(:trade AS uuid))",
    ]
    binds: dict[str, Any] = {
        "scen": scen_json,
        "run_id": run_id,
        "curve": curve_id,
        "trade": trade_id,
    }
    if group_by == "pillar":
        select = (
            "SELECT s.curve_id || ':' || coalesce(s.quote_index::text, 'p') AS key, "
            "max(s.curve_name) || coalesce(' ' || max(s.pillar), '') AS name, "
            "s.curve_id, max(s.curve_name) AS curve_name, max(s.pillar) AS pillar, "
            "s.quote_index, max(s.quote_label) AS quote_label, u.currency, sum(u.delta) AS delta, "
            "count(DISTINCT u.position_id) AS trades, min(s.scenario) AS ord "
        )
        group = " GROUP BY s.curve_id, s.quote_index, u.currency"
        default = "ord"
    elif group_by == "curve":
        select = (
            "SELECT s.curve_id AS key, max(s.curve_name) AS name, s.curve_id, "
            "max(s.curve_name) AS curve_name, NULL AS pillar, NULL::int AS quote_index, "
            "NULL AS quote_label, u.currency, sum(u.delta) AS delta, "
            "count(DISTINCT u.position_id) AS trades, min(s.scenario) AS ord "
        )
        group = " GROUP BY s.curve_id, u.currency"
        default = "ord"
    elif group_by == "trade":
        select = (
            "SELECT u.position_id::text AS key, max(u.trade_name) AS name, "
            "u.trade_id::text AS trade_id, max(u.trade_name) AS trade_name, "
            "max(u.product_kind) AS product_kind, max(u.book_id::text) AS book_id, "
            "max(b.name) AS book_name, u.currency, sum(u.delta) AS delta, "
            "count(DISTINCT u.position_id) AS trades "
        )
        group = " GROUP BY u.position_id, u.trade_id, u.currency"
        default = "-abs_delta"
    else:
        key, name = _SENS_GROUPS[group_by]
        select = (
            f"SELECT {key} AS key, {name} AS name, u.currency, sum(u.delta) AS delta, "
            "count(DISTINCT u.position_id) AS trades"
            + (
                ", max(u.book_id::text) AS book_id, max(b.name) AS book_name "
                if group_by == "sub_book"
                else " "
            )
            + (", max(u.product_kind) AS product_kind " if group_by == "product" else "")
        )
        group = f" GROUP BY {key}, u.currency"
        default = "name"
    if q:
        where.append(
            "(s.curve_name ILIKE :q OR u.trade_name ILIKE :q OR b.name ILIKE :q "
            "OR u.product_kind ILIKE :q)"
        )
        binds["q"] = f"%{q}%"
    order = "ord ASC, currency ASC" if default == "ord" and not sort else sens_order(sort, default)
    sql = (
        base  # noqa: S608 -- fixed fragments; values are binds
        + select
        + " FROM u JOIN s ON s.scenario = u.scenario LEFT JOIN app.books AS b ON b.id = u.book_id "
        + "WHERE "
        + " AND ".join(where)
        + group
    )
    async with ro.connect() as conn:
        total = int(
            (await conn.execute(text(f"SELECT count(*) FROM ({sql}) AS t"), binds)).scalar()  # noqa: S608
            or 0
        )
        rows = (
            (
                await conn.execute(
                    text(
                        f"SELECT * FROM ({sql}) AS t "  # noqa: S608 -- order from a fixed set
                        f"ORDER BY {order}, key LIMIT :lim OFFSET :off"
                    ),
                    {**binds, "lim": limit, "off": offset},
                )
            )
            .mappings()
            .all()
        )
    return [dict(r) for r in rows], total


async def sensitivity_curve_totals(ro: AsyncEngine, run_id: str) -> list[dict[str, Any]]:
    """Per (scenario, currency): delta sum and trades (the summary aggregates by curve)."""

    async with ro.connect() as conn:
        rows = (
            (
                await conn.execute(
                    text(
                        "SELECT x.scenario, rs.currency, sum(x.delta) AS delta, "
                        "count(*) AS trades FROM app.run_sensitivities AS rs, "
                        "unnest(rs.scenarios, rs.deltas) AS x(scenario, delta) "
                        "WHERE rs.run_id = CAST(:id AS uuid) GROUP BY x.scenario, rs.currency"
                    ),
                    {"id": run_id},
                )
            )
            .mappings()
            .all()
        )
    return [dict(r) for r in rows]


async def iter_sensitivities(ro: AsyncEngine, run_id: str) -> AsyncIterator[list[dict[str, Any]]]:
    """Every (position, scenario) delta, position order (the CSV export)."""

    after = ""
    while True:
        async with ro.connect() as conn:
            rows = (
                (
                    await conn.execute(
                        text(
                            "SELECT rs.position_id::text AS position_id, "
                            "rs.trade_id::text AS trade_id, "
                            "rs.trade_name, rs.product_kind, b.name AS book_name, rs.currency, "
                            "rs.scenarios, rs.npvs, rs.deltas FROM app.run_sensitivities AS rs "
                            "LEFT JOIN app.books AS b ON b.id = rs.book_id "
                            "WHERE rs.run_id = CAST(:id AS uuid) AND rs.position_id::text > :after "
                            "ORDER BY rs.position_id::text LIMIT 2000"
                        ),
                        {"id": run_id, "after": after},
                    )
                )
                .mappings()
                .all()
            )
        if not rows:
            return
        after = str(rows[-1]["position_id"])
        yield [dict(r) for r in rows]


__all__ = [
    "BOOK_SCOPE_CTE",
    "RESULT_SORT_KEYS",
    "SENS_SORT_KEYS",
    "add_progress_done",
    "add_scenario_done",
    "any_active_run",
    "block_status",
    "book_for_run",
    "check_rerunnable",
    "claim_task",
    "count_positions",
    "done_position_ids",
    "error_cause_rows",
    "finish_run_now",
    "finish_task",
    "get_run",
    "insert_run",
    "insert_run_conn",
    "iter_results",
    "iter_sensitivities",
    "last_block_build",
    "list_runs",
    "maybe_finalize",
    "merge_sensitivity",
    "object_names",
    "pinned_curves",
    "plan_next_run",
    "recover_stale",
    "refresh_progress",
    "request_cancel",
    "require_ids",
    "result_order",
    "results_page",
    "runs_to_sweep",
    "sens_order",
    "sensitivity_curve_totals",
    "sensitivity_redo_ids",
    "sensitivity_rows",
    "snapshot_for_run",
    "summary_rows",
    "task_heartbeat",
    "unpriced_position_ids",
    "write_batch",
    "write_sensitivities",
]
