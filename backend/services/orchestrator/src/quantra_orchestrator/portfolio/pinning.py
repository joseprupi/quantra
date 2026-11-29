"""Pricing against a market snapshot: pinned entity reads and pinned quotes.

Every ``POST /v1/price/*`` route accepts an optional ``market_snapshot_id``.
One shared dependency (:func:`market_pin`) loads the snapshot (owner scope,
frozen, same ``as_of`` as the request) and hands the route two wrappers:

* :func:`pricing_ro_engine` — the ``app_ro`` engine, wrapped so that every
  read of a market-object table (``app.curves``, ``app.curve_sets``,
  ``app.vol_surfaces``, ``app.credit_curves``, ``app.indices``,
  ``app.swaption_models``, ``app.fx_spots``, ``app.commodity_curves``,
  ``app.commodity_spot_prices``) returns the snapshot's PINNED version of the
  row (the audit-trail payload in ``app.entity_versions``), never the live
  head. The same query is also run against the live table: a live object the
  request reads that the snapshot does not hold is refused with 422
  ``snapshot_missing_item`` naming it. Trades and every other table read
  live.
* :func:`pricing_md_client` — a market-data client that answers only from the
  snapshot's frozen quote values (``market_snapshot_quotes``); a quote the
  snapshot does not hold is a miss (the route's usual quote-resolution 422).

The assemblers, translators and engine encoders are unchanged: they read
through the wrappers exactly as they read the live catalog. Without
``market_snapshot_id`` both dependencies return the live engine / client
unchanged.

The pin is also published on a context variable for the request so the
pricing-history write (:func:`current_market_snapshot_id`), the response
models and the trace (stage ``snapshot``) carry the snapshot id without
per-route code.
"""

from __future__ import annotations

import asyncio
import re
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, date, datetime
from typing import Any, cast

from fastapi import Depends, Request
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine
from sqlalchemy.sql.elements import TextClause

from quantra_common.auth.context import AuthContext
from quantra_common.md_client import MdClient
from quantra_common.types.market_data import ResolvedQuote, SeriesPoint
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import get_app_ro_engine
from quantra_orchestrator.md import get_md_client
from quantra_orchestrator.portfolio.context import PIN, MarketPin
from quantra_orchestrator.portfolio.errors import (
    MarketSnapshotAsOfError,
    MarketSnapshotConflictError,
    MarketSnapshotNotFoundError,
    MarketSnapshotNotFrozenError,
    SnapshotMissingItemError,
)
from quantra_orchestrator.portfolio.kinds import ITEM_KIND_BY_TABLE

# ---------------------------------------------------------------------------
# Pinned SQL reads
# ---------------------------------------------------------------------------

_KEYWORDS = (
    "WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|FULL|CROSS|ON|ORDER|GROUP|LIMIT|OFFSET|FOR|"
    "UNION|HAVING|WINDOW|USING|NATURAL|LATERAL"
)
_TABLE_RE = re.compile(
    r"\b(?P<kw>FROM|JOIN)\s+app\.(?P<table>"
    + "|".join(sorted(ITEM_KIND_BY_TABLE, key=len, reverse=True))
    + r")\b(?:\s+(?:AS\s+)?(?!(?:"
    + _KEYWORDS
    + r")\b)(?P<alias>[A-Za-z_][A-Za-z0-9_]*))?",
    re.IGNORECASE,
)


def touches_market_tables(sql: str) -> bool:
    return _TABLE_RE.search(sql) is not None


def _items_source(kind: str, snapshot_id: str, overrides: dict[str, int] | None) -> str:
    """``(entity_id, version)`` rows of one kind: the snapshot's, minus/plus the overrides."""

    base = (
        "SELECT msi.entity_id, msi.version FROM app.market_snapshot_items AS msi "  # noqa: S608
        f"WHERE msi.snapshot_id = CAST('{snapshot_id}' AS uuid) AND msi.kind = '{kind}'"
    )
    if not overrides:
        return f"({base})"
    ids = [str(uuid.UUID(k)) for k in overrides]
    versions = [int(v) for v in overrides.values()]
    excluded = ", ".join(f"'{i}'" for i in ids)
    values = ", ".join(f"(CAST('{i}' AS uuid), {v})" for i, v in zip(ids, versions, strict=True))
    return (
        f"({base} AND msi.entity_id NOT IN ({excluded}) "  # noqa: S608
        f"UNION ALL SELECT o.entity_id, o.version FROM (VALUES {values}) AS o(entity_id, version))"
    )


def _pinned_relation(
    table: str, snapshot_id: str, overrides: dict[str, dict[str, int]] | None = None
) -> str:
    """A relation with the table's row type holding the snapshot's pinned rows.

    Each row is the audit-trail payload of the pinned version laid over the
    live head row (so a column added by a later migration, absent from an
    older payload, keeps its stored value), with the owner taken from the
    version row. ``table`` and ``kind`` come from a fixed allow-list and
    ``snapshot_id`` is a validated UUID. ``overrides`` (kind -> {id ->
    version}) reads those objects at another version (validated UUIDs and
    integers).
    """

    kind = ITEM_KIND_BY_TABLE[table]
    items = _items_source(kind, snapshot_id, (overrides or {}).get(kind))
    return (
        f"(SELECT r.* FROM {items} AS msi "  # noqa: S608 -- allow-listed names
        "JOIN app.entity_versions AS mev "
        f"ON mev.entity_type = '{table}' AND mev.entity_id = msi.entity_id "
        "AND mev.version_no = msi.version "
        "CROSS JOIN LATERAL jsonb_populate_record("
        f"(SELECT h FROM app.{table} AS h WHERE h.id = msi.entity_id), "
        "mev.payload || jsonb_build_object('owner_uid', mev.owner_uid, 'deleted_at', NULL)"
        ") AS r)"
    )


def rewrite_pinned(
    sql: str, snapshot_id: str, overrides: dict[str, dict[str, int]] | None = None
) -> tuple[str, list[str]]:
    """Point every market-table reference in ``sql`` at the snapshot's pinned rows.

    Returns the rewritten SQL and the tables it touched (in order).
    """

    str(uuid.UUID(snapshot_id))  # refuse anything but a UUID before it reaches SQL
    touched: list[str] = []

    def _sub(match: re.Match[str]) -> str:
        table = match.group("table").lower()
        alias = match.group("alias") or table
        touched.append(table)
        return f"{match.group('kw')} {_pinned_relation(table, snapshot_id, overrides)} AS {alias}"

    return _TABLE_RE.sub(_sub, sql), touched


class _PinnedConnection:
    """Wraps an ``AsyncConnection``: market-table reads return pinned rows."""

    def __init__(self, conn: Any, pin: MarketPin) -> None:  # noqa: ANN401 -- SQLAlchemy conn
        self._conn = conn
        self._pin = pin

    def __getattr__(self, name: str) -> Any:  # noqa: ANN401 -- transparent proxy
        return getattr(self._conn, name)

    async def execute(self, statement: Any, parameters: Any = None, **kwargs: Any) -> Any:  # noqa: ANN401
        if not isinstance(statement, TextClause):
            return await self._conn.execute(statement, parameters, **kwargs)
        sql = str(statement)
        if not touches_market_tables(sql):
            return await self._conn.execute(statement, parameters, **kwargs)
        rewritten, tables = rewrite_pinned(sql, self._pin.snapshot_id, self._pin.overrides)
        live = await self._conn.execute(statement, parameters, **kwargs)
        live_rows = [dict(r) for r in live.mappings().all()]
        pinned = await self._conn.execute(text(rewritten), parameters, **kwargs)
        frozen = pinned.freeze()
        pinned_rows = [dict(r) for r in frozen().mappings().all()]
        pinned_ids = {str(r.get("id")) for r in pinned_rows if r.get("id") is not None}
        missing = [
            {
                "kind": ITEM_KIND_BY_TABLE[tables[0]],
                "id": str(r["id"]),
                "name": r.get("name"),
            }
            for r in live_rows
            if r.get("id") is not None and str(r["id"]) not in pinned_ids
        ]
        if missing:
            raise SnapshotMissingItemError(
                snapshot_id=self._pin.snapshot_id,
                snapshot_name=self._pin.name,
                missing=missing,
            )
        return frozen()


class PinnedEngine:
    """Duck-typed ``AsyncEngine`` whose connections read the snapshot's pinned rows."""

    def __init__(self, engine: AsyncEngine, pin: MarketPin) -> None:
        self._engine = engine
        self._pin = pin

    def __getattr__(self, name: str) -> Any:  # noqa: ANN401 -- transparent proxy
        return getattr(self._engine, name)

    @asynccontextmanager
    async def connect(self) -> AsyncIterator[_PinnedConnection]:
        async with self._engine.connect() as conn:
            yield _PinnedConnection(conn, self._pin)

    @asynccontextmanager
    async def begin(self) -> AsyncIterator[_PinnedConnection]:
        async with self._engine.begin() as conn:
            yield _PinnedConnection(conn, self._pin)


# ---------------------------------------------------------------------------
# Pinned quotes
# ---------------------------------------------------------------------------


class SnapshotQuoteClient:
    """Answers ``resolve_quotes`` from the snapshot's frozen values only."""

    def __init__(self, pin: MarketPin) -> None:
        self._pin = pin

    async def resolve_quotes(
        self,
        canonical_ids: list[str],
        as_of: date | datetime,
        *,
        snapshot_version: str | None = None,
    ) -> list[ResolvedQuote]:
        day = as_of.date() if isinstance(as_of, datetime) else as_of
        requested = datetime(day.year, day.month, day.day, tzinfo=UTC)
        out: list[ResolvedQuote] = []
        for cid in canonical_ids:
            hit = self._pin.quotes.get((cid, day))
            if hit is None:
                out.append(ResolvedQuote(canonical_id=cid, requested_as_of=requested, found=False))
                continue
            value, source = hit
            out.append(
                ResolvedQuote(
                    canonical_id=cid,
                    requested_as_of=requested,
                    found=True,
                    is_exact=True,
                    resolved_as_of=requested,
                    value=value,
                    source=source or f"market snapshot {self._pin.name}",
                    source_label=f"market snapshot {self._pin.name}",
                )
            )
        return out

    async def series_points(
        self, canonical_id: str, start: date, end: date, *, limit: int = 5000
    ) -> list[SeriesPoint]:
        """The series values the snapshot froze as index fixings, dated ``start`` .. ``end``.

        Never the live series: a series the snapshot froze no value of answers ``[]``
        (the index then has its manual fixings only).
        """

        rows = self._pin.fixings.get(canonical_id)
        reader = self._pin.fixings_reader
        if rows is None and reader is not None:
            rows = await reader.series(canonical_id)
        out = [
            SeriesPoint(
                canonical_id=canonical_id,
                as_of=day,
                value=value,
                units=units,
                source=source or f"market snapshot {self._pin.name}",
                source_label=f"market snapshot {self._pin.name}",
            )
            for day, value, units, source in rows or []
            if start <= day <= end
        ]
        return out[:limit]

    async def aclose(self) -> None:
        return None


# ---------------------------------------------------------------------------
# The shared dependency
# ---------------------------------------------------------------------------


async def _json_body(request: Request) -> dict[str, Any]:
    try:
        body = await request.json()
    except Exception:
        return {}
    return body if isinstance(body, dict) else {}


async def load_market_pin(
    *,
    ro_engine: AsyncEngine,
    owner_uid: str,
    snapshot_id: str,
) -> MarketPin:
    """Load a live, frozen market snapshot of ``owner_uid`` with its quotes."""

    async with ro_engine.connect() as conn:
        row = (
            (
                await conn.execute(
                    text(
                        "SELECT id::text AS id, name, as_of, status, "
                        "(SELECT count(*) FROM app.market_snapshot_items AS i "
                        " WHERE i.snapshot_id = s.id) AS item_count "
                        "FROM app.market_snapshots AS s "
                        "WHERE s.id = CAST(:id AS uuid) AND s.owner_uid = :owner_uid "
                        "AND s.deleted_at IS NULL"
                    ),
                    {"id": snapshot_id, "owner_uid": owner_uid},
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            raise MarketSnapshotNotFoundError(snapshot_id)
        if row["status"] != "frozen":
            raise MarketSnapshotNotFrozenError(snapshot_id)
        quotes = (
            (
                await conn.execute(
                    text(
                        "SELECT canonical_id, as_of, value, source "
                        "FROM app.market_snapshot_quotes WHERE snapshot_id = CAST(:id AS uuid)"
                    ),
                    {"id": snapshot_id},
                )
            )
            .mappings()
            .all()
        )
    return MarketPin(
        snapshot_id=str(row["id"]),
        name=str(row["name"]),
        as_of=row["as_of"],
        item_count=int(row["item_count"] or 0),
        quotes={
            (str(q["canonical_id"]), q["as_of"]): (float(q["value"]), q["source"]) for q in quotes
        },
        fixings_reader=SnapshotFixingsReader(ro_engine, str(row["id"])),
    )


FixingRow = tuple[date, float, str | None, str | None]


class SnapshotFixingsReader:
    """The index fixings a snapshot froze, read one series at a time on first use.

    Shared by every price that reads the pin (a valuation run's tasks reuse
    one pin): each series is read once, concurrent first reads wait for the
    same query.
    """

    def __init__(self, ro_engine: AsyncEngine, snapshot_id: str) -> None:
        self._engine = ro_engine
        self.snapshot_id = snapshot_id
        self._loaded: dict[str, asyncio.Task[list[FixingRow]]] = {}

    async def series(self, canonical_id: str) -> list[FixingRow]:
        task = self._loaded.get(canonical_id)
        if task is None or (task.done() and task.exception() is not None):
            task = asyncio.ensure_future(self._read(canonical_id))
            self._loaded[canonical_id] = task
        return await asyncio.shield(task)

    async def _read(self, canonical_id: str) -> list[FixingRow]:
        async with self._engine.connect() as conn:
            rows = (
                await conn.execute(
                    text(
                        "SELECT fixing_date, value, units, source "
                        "FROM app.market_snapshot_fixings "
                        "WHERE snapshot_id = CAST(:id AS uuid) AND canonical_id = :cid "
                        "ORDER BY fixing_date"
                    ),
                    {"id": self.snapshot_id, "cid": canonical_id},
                )
            ).all()
        return [(r[0], float(r[1]), r[2], r[3]) for r in rows]


async def load_snapshot_fixings(
    ro_engine: AsyncEngine, snapshot_id: str
) -> dict[str, list[FixingRow]]:
    """Every index fixing a snapshot froze, by series, oldest first."""

    async with ro_engine.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT canonical_id, fixing_date, value, units, source "
                    "FROM app.market_snapshot_fixings WHERE snapshot_id = CAST(:id AS uuid) "
                    "ORDER BY canonical_id, fixing_date"
                ),
                {"id": snapshot_id},
            )
        ).all()
    out: dict[str, list[FixingRow]] = {}
    for r in rows:
        out.setdefault(str(r[0]), []).append((r[1], float(r[2]), r[3], r[4]))
    return out


async def market_pin(
    request: Request,
    ctx: AuthContext = Depends(get_auth_context),
    ro_engine: AsyncEngine = Depends(get_app_ro_engine),
) -> MarketPin | None:
    """Resolve ``market_snapshot_id`` from the pricing request body (once per request).

    Refuses a snapshot that is not the caller's (404 ``market_snapshot_not_found``),
    one still being built (409 ``market_snapshot_not_frozen``), a request that
    also names a quote snapshot (422 ``market_snapshot_conflict``) and a request
    ``as_of`` other than the snapshot's (422 ``pricing_as_of_mismatch``). A
    malformed id is left to the route's body validation.
    """

    body = await _json_body(request)
    raw = body.get("market_snapshot_id")
    if raw is None:
        PIN.set(None)
        return None
    try:
        snapshot_id = str(uuid.UUID(str(raw)))
    except ValueError:
        PIN.set(None)
        return None
    if body.get("snapshot_id") is not None:
        raise MarketSnapshotConflictError
    pin = await load_market_pin(ro_engine=ro_engine, owner_uid=ctx.uid, snapshot_id=snapshot_id)
    as_of = body.get("as_of")
    if isinstance(as_of, str) and as_of[:10] != pin.as_of.isoformat():
        raise MarketSnapshotAsOfError(
            snapshot_id=pin.snapshot_id, name=pin.name, snapshot_as_of=pin.as_of, as_of=as_of
        )
    PIN.set(pin)
    return pin


def pricing_ro_engine(
    pin: MarketPin | None = Depends(market_pin),
    ro_engine: AsyncEngine = Depends(get_app_ro_engine),
) -> AsyncEngine:
    """The ``app_ro`` engine, pinned to the request's market snapshot when it names one."""

    if pin is None:
        return ro_engine
    return cast("AsyncEngine", PinnedEngine(ro_engine, pin))


def pricing_md_client(
    request: Request,
    pin: MarketPin | None = Depends(market_pin),
) -> MdClient:
    """The market-data client, or the snapshot's frozen quotes when the request names one.

    With a snapshot the live client is not needed (no 503 when it is missing).
    """

    if pin is None:
        return get_md_client(request)
    return cast("MdClient", SnapshotQuoteClient(pin))


__all__ = [
    "MarketPin",
    "PinnedEngine",
    "SnapshotFixingsReader",
    "SnapshotQuoteClient",
    "load_market_pin",
    "load_snapshot_fixings",
    "market_pin",
    "pricing_md_client",
    "pricing_ro_engine",
    "rewrite_pinned",
    "touches_market_tables",
]
