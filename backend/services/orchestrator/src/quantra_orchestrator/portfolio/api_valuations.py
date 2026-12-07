"""``GET /v1/{product}/{id}/valuations``: the NPV of one trade on every date it was priced.

Every pricing call by reference writes one ``app.pricing_history`` row naming
the trade's priced row (``trade_entity_type`` / ``trade_entity_id``), its
``as_of``, the request and the response: a Price click on the trade page
(``source`` ``manual``) and every valuation run of a book that holds the trade
(``source`` ``run``, with ``run_id``). This route reads those rows back for one
trade. A portal save (a record row pointing at its priced row through
``request.appId``) resolves to its priced row, the rule the trade lists use.

See ``docs/portfolio.md`` ("Valuations per trade").
"""

from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any, Final, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import get_app_ro_engine
from quantra_orchestrator.data.schemas import CountedPageMeta
from quantra_orchestrator.data.trade_lists import bad_query
from quantra_orchestrator.portfolio.errors import TradeNotFoundError
from quantra_orchestrator.portfolio.kinds import PRODUCT_KINDS
from quantra_orchestrator.schemas import error_responses

router = APIRouter(tags=["portfolio", "valuations"], responses=error_responses(401, 422, 503))

ValuationSource = Literal["run", "manual"]
ValuationStatus = Literal["priced", "refused", "failed"]

# Public sort key -> SQL expression over the ``rows`` CTE.
VALUATION_SORTS: Final[dict[str, str]] = {
    "as_of": "v.as_of",
    "priced_at": "v.created_at",
    "npv": "v.npv",
}

# Response keys that are not measures: the NPV itself and the echo of the
# request a commodity swap response carries around its ``result``.
_NOT_MEASURES: Final[frozenset[str]] = frozenset({"npv", "as_of", "result"})
_CURRENCY_KEYS: Final[tuple[str, ...]] = ("npv_currency", "currency", "reporting_currency")
_TRACE_WINDOW: Final[timedelta] = timedelta(minutes=10)
_HTTP_CLIENT_ERROR: Final[range] = range(400, 500)


class ValuationError(BaseModel):
    model_config = ConfigDict(extra="allow")

    code: str
    message: str
    details: list[dict[str, Any]] | None = None


class TradeValuation(BaseModel):
    """One pricing of the trade (one ``app.pricing_history`` row)."""

    history_id: UUID
    as_of: date | None = None
    priced_at: datetime = Field(description="When the row was written.")
    status: ValuationStatus
    npv: float | None = None
    currency: str | None = Field(
        default=None,
        description="The NPV's currency: the one the result states, else the trade's currency.",
    )
    previous_as_of: date | None = Field(
        default=None,
        description="The closest earlier as_of with a priced row (within the filters).",
    )
    change: float | None = Field(
        default=None,
        description="npv minus the npv of the last priced row of previous_as_of.",
    )
    measures: dict[str, Any] = Field(
        default_factory=dict,
        description=(
            "Every other non-null field of the result (fair rate / spread, prices, "
            "greeks, leg NPVs, extras...), cash flows left out."
        ),
    )
    error: ValuationError | None = None
    source: ValuationSource
    run_id: UUID | None = None
    run_status: str | None = None
    book_id: UUID | None = Field(default=None, description="The book the run valued.")
    book_name: str | None = None
    market_snapshot_id: UUID | None = None
    snapshot_name: str | None = None
    trade_version: int | None = Field(
        default=None, description="The trade's audit-trail version that was priced."
    )
    priced_trade_id: UUID = Field(description="The row the call priced (a save's priced row).")
    engine_version: str | None = Field(
        default=None, description="Engine version recorded by the run (null outside runs)."
    )
    request_id: str | None = Field(
        default=None,
        description="Request id of the call's trace when one was recorded (Investigate).",
    )


class ValuationSummary(BaseModel):
    count: int = Field(description="Rows matching the filters.")
    priced: int = 0
    refused: int = 0
    failed: int = 0
    first_as_of: date | None = None
    last_as_of: date | None = None
    last_npv: float | None = Field(
        default=None, description="NPV of the last priced row (latest as_of, then latest written)."
    )
    last_npv_as_of: date | None = Field(
        default=None, description="as_of of that row (last_as_of may be a later refused row)."
    )
    last_currency: str | None = None
    previous_as_of: date | None = None
    previous_npv: float | None = None
    change: float | None = Field(
        default=None, description="last_npv minus previous_npv (the closest earlier as_of)."
    )


class TradeValuationPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[TradeValuation] = Field(default_factory=list)
    page: CountedPageMeta
    summary: ValuationSummary


# --------------------------------------------------------------------------- helpers


def _result_of(response: dict[str, Any]) -> dict[str, Any]:
    """The result object of a stored response (a commodity swap nests it under ``result``)."""

    if "npv" not in response and isinstance(response.get("result"), dict):
        return dict(response["result"])
    return response


def _drop_flows(value: Any) -> Any:  # noqa: ANN401 -- a JSON value
    if isinstance(value, dict):
        return {k: _drop_flows(v) for k, v in value.items() if "flow" not in k}
    if isinstance(value, list):
        return [_drop_flows(v) for v in value]
    return value


def measures_of(response: dict[str, Any]) -> dict[str, Any]:
    """Every non-null field of the result except the NPV and the cash flows."""

    result = _result_of(response)
    measures: dict[str, Any] = {}
    for key, value in result.items():
        if key in _NOT_MEASURES or value is None or "flow" in key:
            continue
        measures[key] = _drop_flows(value)
    return measures


def currency_of(response: dict[str, Any], fallback: str | None) -> str | None:
    result = _result_of(response)
    for key in _CURRENCY_KEYS:
        value = result.get(key)
        if isinstance(value, str) and len(value) == 3 and value.isalpha():  # noqa: PLR2004
            return value.upper()
    return fallback


def error_of(response: dict[str, Any]) -> tuple[ValuationStatus, ValuationError] | None:
    """``(status, error)`` of a failure row, ``None`` for a result row.

    A failure row is ``{"error": {status_code?, error | message, code, details?}}``
    (the envelope the caller saw, or a run's error). 4xx (or no status code) is
    ``refused`` (the inputs were refused), anything else ``failed``.
    """

    raw = response.get("error")
    if not isinstance(raw, dict):
        return None
    code = str(raw.get("code") or "pricing_failed")
    message = str(raw.get("error") or raw.get("message") or "")
    details = raw.get("details")
    status_code = raw.get("status_code")
    status: ValuationStatus = "refused"
    if (isinstance(status_code, int) and status_code not in _HTTP_CLIENT_ERROR) or (
        status_code is None and (code.startswith("http_5") or code == "npv_missing")
    ):
        status = "failed"
    return status, ValuationError(
        code=code,
        message=message,
        details=(
            [d for d in details if isinstance(d, dict)][:5] if isinstance(details, list) else None
        ),
    )


def parse_valuation_sort(sort: str | None) -> tuple[str, bool]:
    """``(SQL expression, descending)``; default newest as_of first."""

    if sort is None or not sort.strip():
        return VALUATION_SORTS["as_of"], True
    descending = sort.startswith("-")
    key = sort.lstrip("-+").strip()
    if key not in VALUATION_SORTS:
        raise bad_query(
            "sort", f"must be one of {', '.join(VALUATION_SORTS)}, optionally prefixed with '-'"
        )
    return VALUATION_SORTS[key], descending


# SQL: the NPV and status of a row, from its JSON response (no Python round trip
# for the summary and the change vs the previous as_of).
_NPV_SQL: Final[str] = (
    "CASE WHEN jsonb_typeof(h.response->'npv') = 'number' THEN (h.response->>'npv')::float8 "
    "WHEN jsonb_typeof(h.response->'result'->'npv') = 'number' "
    "THEN (h.response->'result'->>'npv')::float8 END"
)
_STATUS_SQL: Final[str] = (
    "CASE WHEN h.response ? 'error' THEN "
    "  CASE WHEN jsonb_typeof(h.response->'error'->'status_code') = 'number' "
    "       AND (h.response->'error'->>'status_code')::int NOT BETWEEN 400 AND 499 THEN 'failed' "
    "       WHEN NOT (h.response->'error' ? 'status_code') "
    "       AND (h.response->'error'->>'code' LIKE 'http\\_5%' "
    "            OR h.response->'error'->>'code' = 'npv_missing') THEN 'failed' "
    "       ELSE 'refused' END "
    f"WHEN ({_NPV_SQL}) IS NULL THEN 'failed' ELSE 'priced' END"
)


def _rows_cte(*, latest: bool) -> str:
    """``rows``: the trade's history rows within the filters (one per as_of and run with latest)."""

    base = (
        "SELECT h.id, h.as_of, h.created_at, h.run_id, h.market_snapshot_id, h.trade_version, "  # noqa: S608 -- constant SQL and an allow-listed sort
        "h.trade_entity_id, "
        f"({_NPV_SQL}) AS npv, ({_STATUS_SQL}) AS status, "
        "row_number() OVER (PARTITION BY h.as_of, COALESCE(h.run_id::text, 'manual') "
        "  ORDER BY h.created_at DESC, h.id DESC) AS rn "
        "FROM app.pricing_history AS h "
        "WHERE h.owner_uid = :owner AND h.trade_entity_type = :kind "
        "AND h.trade_entity_id = ANY(:ids) "
        "AND (CAST(:date_from AS date) IS NULL OR h.as_of >= CAST(:date_from AS date)) "
        "AND (CAST(:date_to AS date) IS NULL OR h.as_of <= CAST(:date_to AS date)) "
        "AND (:source = 'all' OR (:source = 'run') = (h.run_id IS NOT NULL))"
    )
    keep = " WHERE rn = 1" if latest else ""
    return f"WITH base AS MATERIALIZED ({base}), rows AS (SELECT * FROM base{keep}) "  # noqa: S608 -- constant SQL and an allow-listed sort


async def _resolve_trade(
    ro: AsyncEngine, owner: str, kind: str, trade_id: UUID
) -> tuple[list[str], str | None]:
    """The row ids whose history is the trade's (the row and its priced row) + its currency."""

    spec = PRODUCT_KINDS[kind][0]
    async with ro.connect() as conn:
        row = (
            (
                await conn.execute(
                    text(
                        "SELECT t.id::text AS id, t.priced_row_id::text AS priced_id, "  # noqa: S608 -- allow-list
                        "COALESCE(t.currency, p.currency) AS currency "
                        f"FROM app.{spec.table} AS t "
                        f"LEFT JOIN app.{spec.table} AS p "
                        "  ON p.id = t.priced_row_id AND p.owner_uid = t.owner_uid "
                        "WHERE t.owner_uid = :owner AND t.id = CAST(:id AS uuid)"
                    ),
                    {"owner": owner, "id": str(trade_id)},
                )
            )
            .mappings()
            .first()
        )
    if row is None:
        raise TradeNotFoundError([{"product_kind": kind, "trade_id": str(trade_id)}])
    ids = [str(row["id"])]
    if row["priced_id"]:
        ids.append(str(row["priced_id"]))
    currency = row["currency"]
    return ids, str(currency) if currency else None


async def _trace_ids(ro: AsyncEngine, owner: str, rows: list[dict[str, Any]]) -> dict[str, str]:
    """``history id -> request id`` from the ``history_write`` stage of the calls' traces."""

    manual = [r for r in rows if r["run_id"] is None]
    if not manual:
        return {}
    times = [r["created_at"] for r in manual]
    async with ro.connect() as conn:
        result = await conn.execute(
            text(
                "SELECT payload->>'pricing_history_id' AS hid, request_id "
                "FROM app.pricing_traces "
                "WHERE owner_uid = :owner AND ts BETWEEN :t0 AND :t1 "
                "AND stage = 'history_write' "
                "AND payload->>'pricing_history_id' = ANY(:ids)"
            ),
            {
                "owner": owner,
                "t0": min(times) - _TRACE_WINDOW,
                "t1": max(times) + _TRACE_WINDOW,
                "ids": [str(r["id"]) for r in manual],
            },
        )
        return {str(r["hid"]): str(r["request_id"]) for r in result.mappings()}


async def list_trade_valuations(
    ro: AsyncEngine,
    owner: str,
    kind: str,
    trade_id: UUID,
    *,
    date_from: date | None,
    date_to: date | None,
    source: str,
    latest: bool,
    sort: str | None,
    limit: int,
    offset: int,
) -> TradeValuationPage:
    if date_from and date_to and date_from > date_to:
        raise bad_query("from", "must not be after to")
    order, descending = parse_valuation_sort(sort)
    direction = "DESC" if descending else "ASC"
    ids, trade_currency = await _resolve_trade(ro, owner, kind, trade_id)
    binds: dict[str, Any] = {
        "owner": owner,
        "kind": kind,
        "ids": [UUID(i) for i in ids],
        "date_from": date_from,
        "date_to": date_to,
        "source": source,
        "limit": limit,
        "offset": offset,
    }
    cte = _rows_cte(latest=latest)
    # Change vs the closest earlier as_of: its last priced row.
    page_sql = (
        cte  # noqa: S608 -- constant SQL and an allow-listed sort
        + "SELECT v.id, v.as_of, v.created_at, v.run_id, v.market_snapshot_id, "  # noqa: S608
        "v.trade_version, v.trade_entity_id, v.npv, v.status, h.response, "
        "prev.as_of AS previous_as_of, prev.npv AS previous_npv, "
        "r.status AS run_status, r.book_id, r.engine_version, b.name AS book_name, "
        "s.name AS snapshot_name "
        "FROM rows AS v "
        "JOIN app.pricing_history AS h ON h.id = v.id "
        "LEFT JOIN LATERAL (SELECT p.as_of, p.npv FROM rows AS p "
        "  WHERE p.status = 'priced' AND p.as_of < v.as_of "
        "  ORDER BY p.as_of DESC, p.created_at DESC LIMIT 1) AS prev ON true "
        "LEFT JOIN app.runs AS r ON r.id = v.run_id "
        "LEFT JOIN app.books AS b ON b.id = r.book_id "
        "LEFT JOIN app.market_snapshots AS s ON s.id = v.market_snapshot_id "
        f"ORDER BY {order} {direction} NULLS LAST, v.created_at {direction}, v.id {direction} "
        "LIMIT :limit OFFSET :offset"
    )
    summary_sql = (
        cte  # noqa: S608 -- constant SQL and an allow-listed sort
        + "SELECT count(*) AS count, "
        "count(*) FILTER (WHERE status = 'priced') AS priced, "
        "count(*) FILTER (WHERE status = 'refused') AS refused, "
        "count(*) FILTER (WHERE status = 'failed') AS failed, "
        "min(as_of) AS first_as_of, max(as_of) AS last_as_of FROM rows"
    )
    last_sql = (
        cte  # noqa: S608 -- constant SQL and an allow-listed sort
        + "SELECT l.id, l.as_of, l.npv, h.response, prev.as_of AS previous_as_of, "
        "prev.npv AS previous_npv FROM "
        "(SELECT * FROM rows WHERE status = 'priced' AND as_of IS NOT NULL "
        " ORDER BY as_of DESC, created_at DESC LIMIT 1) AS l "
        "JOIN app.pricing_history AS h ON h.id = l.id "
        "LEFT JOIN LATERAL (SELECT p.as_of, p.npv FROM rows AS p "
        "  WHERE p.status = 'priced' AND p.as_of < l.as_of "
        "  ORDER BY p.as_of DESC, p.created_at DESC LIMIT 1) AS prev ON true"
    )
    async with ro.connect() as conn:
        page_rows = [dict(r) for r in (await conn.execute(text(page_sql), binds)).mappings()]
        counts = (await conn.execute(text(summary_sql), binds)).mappings().one()
        last = (await conn.execute(text(last_sql), binds)).mappings().first()
    traces = await _trace_ids(ro, owner, page_rows)

    items: list[TradeValuation] = []
    for row in page_rows:
        response = row["response"] if isinstance(row["response"], dict) else {}
        failure = error_of(response)
        npv = row["npv"] if row["status"] == "priced" else None
        previous = row["previous_npv"]
        items.append(
            TradeValuation(
                history_id=row["id"],
                as_of=row["as_of"],
                priced_at=row["created_at"],
                status=row["status"],
                npv=npv,
                currency=currency_of(response, trade_currency),
                previous_as_of=row["previous_as_of"],
                change=(npv - previous) if npv is not None and previous is not None else None,
                measures=measures_of(response) if failure is None else {},
                error=failure[1] if failure is not None else None,
                source="run" if row["run_id"] is not None else "manual",
                run_id=row["run_id"],
                run_status=row["run_status"],
                book_id=row["book_id"],
                book_name=row["book_name"],
                market_snapshot_id=row["market_snapshot_id"],
                snapshot_name=row["snapshot_name"],
                trade_version=row["trade_version"],
                priced_trade_id=row["trade_entity_id"],
                engine_version=row["engine_version"],
                request_id=traces.get(str(row["id"])),
            )
        )

    count = int(counts["count"])
    summary = ValuationSummary(
        count=count,
        priced=int(counts["priced"]),
        refused=int(counts["refused"]),
        failed=int(counts["failed"]),
        first_as_of=counts["first_as_of"],
        last_as_of=counts["last_as_of"],
    )
    if last is not None:
        last_response = last["response"] if isinstance(last["response"], dict) else {}
        summary.last_npv = last["npv"]
        summary.last_npv_as_of = last["as_of"]
        summary.last_currency = currency_of(last_response, trade_currency)
        summary.previous_as_of = last["previous_as_of"]
        summary.previous_npv = last["previous_npv"]
        if last["npv"] is not None and last["previous_npv"] is not None:
            summary.change = last["npv"] - last["previous_npv"]
    return TradeValuationPage(
        items=items,
        page=CountedPageMeta(
            limit=limit,
            offset=offset,
            has_more=offset + len(items) < count,
            total=count,
            total_exact=True,
        ),
        summary=summary,
    )


def _add_valuations_route(kind: str, path: str) -> None:
    @router.get(
        f"{path}/{{trade_id}}/valuations",
        response_model=TradeValuationPage,
        responses=error_responses(404),
        summary=f"The valuations of a {kind} trade over time",
        description=(
            "Every pricing of the trade by reference: Price on the trade page "
            "(``source`` ``manual``) and each valuation run of a book holding it "
            "(``source`` ``run``). A portal save resolves to its priced row. "
            "``from`` / ``to`` filter on ``as_of`` (inclusive); ``source`` "
            "``run`` | ``manual`` | ``all``; ``latest=true`` keeps one row per "
            "as_of and run (the last manual price of a day, every run). ``sort`` "
            f"one of {', '.join(VALUATION_SORTS)} ('-' descending; default "
            "``-as_of``). ``summary``: counts, first / last as_of, the last NPV "
            "and its change vs the previous as_of."
        ),
        name=f"list_{kind}_valuations",
    )
    async def _list(
        *,
        trade_id: UUID,
        ctx: AuthContext = Depends(get_auth_context),
        ro: AsyncEngine = Depends(get_app_ro_engine),
        date_from: date | None = Query(
            default=None, alias="from", description="as_of on or after."
        ),
        date_to: date | None = Query(default=None, alias="to", description="as_of on or before."),
        source: Literal["run", "manual", "all"] = Query(default="all"),
        latest: bool = Query(
            default=False, description="One row per as_of and run (the last manual price of a day)."
        ),
        sort: str | None = Query(default=None),
        limit: int = Query(default=200, ge=1, le=1000),
        offset: int = Query(default=0, ge=0),
    ) -> TradeValuationPage:
        return await list_trade_valuations(
            ro,
            ctx.uid,
            kind,
            trade_id,
            date_from=date_from,
            date_to=date_to,
            source=source,
            latest=latest,
            sort=sort,
            limit=limit,
            offset=offset,
        )


for _kind, (_spec, _path) in PRODUCT_KINDS.items():
    _add_valuations_route(_kind, _path)


__all__ = [
    "VALUATION_SORTS",
    "TradeValuation",
    "TradeValuationPage",
    "ValuationSummary",
    "currency_of",
    "error_of",
    "list_trade_valuations",
    "measures_of",
    "parse_valuation_sort",
    "router",
]
