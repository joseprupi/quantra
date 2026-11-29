"""Build, refreeze and read market snapshots.

A market snapshot pins market objects at audit-trail versions (the content of
each pinned version stays readable in ``app.entity_versions`` forever) and
freezes the market-data values those objects reference, resolved at the
snapshot's date by the same client the pricing routes use
(``MdClient.resolve_quotes``). Pricing with the snapshot then reads both (see
:mod:`quantra_orchestrator.portfolio.pinning`).

Which objects:

* ``scope="all"``: every live market object of the owner at its current version;
* an explicit list: those objects (at the given version, else the current one)
  plus, transitively, every live market object their content references by id
  (a curve set's curves, a basis commodity curve's base, ...).

Which quotes: every ``quote_id`` / ``quote_ids`` entry in the pinned content.
Commodity curves and spot prices read their quotes at their own
``as_of_date`` (as their pricing does); everything else at the snapshot's
``as_of``. A quote market data cannot resolve is listed in
``unresolved_quotes``; the snapshot is still frozen (pricing that reads it
fails with the usual quote-resolution error).
"""

from __future__ import annotations

import json
import re
import uuid
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Any

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.md_client import MdClient, MdClientError
from quantra_orchestrator.data.errors import NameConflictError, NotFoundError
from quantra_orchestrator.data.repository import CrudRepository
from quantra_orchestrator.data.specs import MARKET_SNAPSHOTS_SPEC
from quantra_orchestrator.md import map_md_client_error
from quantra_orchestrator.portfolio.errors import SnapshotItemNotFoundError
from quantra_orchestrator.portfolio.kinds import ITEM_KINDS
from quantra_orchestrator.pricing.fixings import (
    FIXINGS_RESOLVED_KEY,
    FIXINGS_SOURCE_KEY,
    fixings_source_of,
    window_start,
)

_UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
_QUOTE_KEYS = ("quote_id", "quoteId")
_QUOTE_LIST_KEYS = ("quote_ids", "quoteIds")
# An index's ``fixings_source`` names a series read as a fixings history (frozen
# in ``market_snapshot_fixings``), not one quote at the snapshot's date.
_SKIP_KEYS = frozenset({FIXINGS_SOURCE_KEY, FIXINGS_RESOLVED_KEY})
_OWN_DATE_KINDS = frozenset({"commodity_curve", "commodity_spot_price"})
_MAX_CLOSURE_ROUNDS = 16
_MD_BATCH = 500


@dataclass(slots=True)
class PinnedItem:
    kind: str
    id: str
    version: int
    name: str | None
    payload: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class FrozenQuotes:
    quotes: list[dict[str, Any]]
    unresolved: list[dict[str, Any]]
    fixings: list[dict[str, Any]] = field(default_factory=list)


def _repo(rw: AsyncEngine | None = None, ro: AsyncEngine | None = None) -> CrudRepository:
    return CrudRepository(MARKET_SNAPSHOTS_SPEC, rw_engine=rw, ro_engine=ro)


# ---------------------------------------------------------------------------
# Choosing the items
# ---------------------------------------------------------------------------

_LATEST_SQL = (
    "SELECT t.id::text AS id, t.name AS name, v.version_no AS version, v.payload AS payload "
    "FROM app.{table} AS t "
    "JOIN LATERAL (SELECT ev.version_no, ev.payload FROM app.entity_versions AS ev "
    "  WHERE ev.entity_type = '{table}' AND ev.entity_id = t.id "
    "  ORDER BY ev.version_no DESC LIMIT 1) AS v ON true "
    "WHERE t.owner_uid = :uid AND t.deleted_at IS NULL"
)


async def _latest(
    conn: Any,  # noqa: ANN401 -- SQLAlchemy AsyncConnection
    kind: str,
    owner_uid: str,
    ids: list[str] | None,
) -> list[PinnedItem]:
    table = ITEM_KINDS[kind].table
    sql = _LATEST_SQL.format(table=table)
    binds: dict[str, Any] = {"uid": owner_uid}
    if ids is not None:
        sql += " AND t.id::text = ANY(:ids)"
        binds["ids"] = ids
    rows = (await conn.execute(text(sql), binds)).mappings().all()
    return [
        PinnedItem(
            kind=kind,
            id=str(r["id"]),
            version=int(r["version"]),
            name=r["name"],
            payload=dict(r["payload"] or {}),
        )
        for r in rows
    ]


async def _at_version(
    conn: Any,  # noqa: ANN401 -- SQLAlchemy AsyncConnection
    kind: str,
    owner_uid: str,
    entity_id: str,
    version: int,
) -> PinnedItem | None:
    row = (
        (
            await conn.execute(
                text(
                    "SELECT payload FROM app.entity_versions WHERE entity_type = :t "
                    "AND entity_id = CAST(:id AS uuid) AND version_no = :v "
                    "AND owner_uid = :uid AND change_type <> 'delete'"
                ),
                {"t": ITEM_KINDS[kind].table, "id": entity_id, "v": version, "uid": owner_uid},
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        return None
    payload = dict(row["payload"] or {})
    return PinnedItem(
        kind=kind, id=entity_id, version=version, name=payload.get("name"), payload=payload
    )


def _walk(value: Any, out: set[str], quotes: set[str]) -> None:  # noqa: ANN401 -- JSON
    if isinstance(value, dict):
        for key, item in value.items():
            if key in _SKIP_KEYS:
                continue
            if key in _QUOTE_KEYS and isinstance(item, str) and item:
                quotes.add(item)
            elif key in _QUOTE_LIST_KEYS and isinstance(item, list):
                quotes.update(q for q in item if isinstance(q, str) and q)
            else:
                _walk(item, out, quotes)
    elif isinstance(value, list):
        for item in value:
            _walk(item, out, quotes)
    elif isinstance(value, str) and _UUID_RE.match(value):
        out.add(value.lower())


def references(item: PinnedItem) -> tuple[set[str], set[str]]:
    """``(ids referenced by the content, quote ids)`` of one pinned item."""

    ids: set[str] = set()
    quotes: set[str] = set()
    content = {k: v for k, v in item.payload.items() if k != "id"}
    _walk(content, ids, quotes)
    ids.discard(item.id.lower())
    return ids, quotes


async def choose_items(
    ro: AsyncEngine,
    owner_uid: str,
    *,
    scope_all: bool,
    refs: list[tuple[str, str, int | None]] | None = None,
) -> list[PinnedItem]:
    """The items to pin (see the module docstring)."""

    async with ro.connect() as conn:
        if scope_all:
            items: list[PinnedItem] = []
            for kind in ITEM_KINDS:
                items.extend(await _latest(conn, kind, owner_uid, None))
            return items

        chosen: dict[tuple[str, str], PinnedItem] = {}
        missing: list[dict[str, Any]] = []
        for index, (kind, entity_id, version) in enumerate(refs or []):
            if version is None:
                found = await _latest(conn, kind, owner_uid, [entity_id])
                item = found[0] if found else None
            else:
                item = await _at_version(conn, kind, owner_uid, entity_id, version)
            if item is None:
                missing.append({"index": index, "kind": kind, "id": entity_id, "version": version})
                continue
            chosen[(kind, item.id)] = item
        if missing:
            raise SnapshotItemNotFoundError(missing)

        # Add what the chosen objects reference, transitively, at the current version.
        known = {item_id for (_kind, item_id) in chosen}
        frontier = set().union(*(references(i)[0] for i in chosen.values())) - known
        rounds = 0
        while frontier and rounds < _MAX_CLOSURE_ROUNDS:
            rounds += 1
            added: list[PinnedItem] = []
            for kind in ITEM_KINDS:
                added.extend(await _latest(conn, kind, owner_uid, sorted(frontier)))
            for item in added:
                chosen.setdefault((item.kind, item.id), item)
            known |= {i.id for i in added}
            frontier = set().union(*(references(i)[0] for i in added)) - known if added else set()
        return list(chosen.values())


_DATE_FIELDS = ("reference_date", "as_of_date")


def dated_after(items: list[PinnedItem], as_of: date) -> list[dict[str, Any]]:
    """Warnings for items whose own date is after the snapshot's ``as_of``.

    Such an object is kept (the snapshot pins what you have), but pricing at the
    snapshot's date with it will be refused by the usual as-of checks.
    """

    out: list[dict[str, Any]] = []
    for item in items:
        for key in _DATE_FIELDS:
            raw = item.payload.get(key)
            if not isinstance(raw, str):
                continue
            try:
                day = date.fromisoformat(raw[:10])
            except ValueError:
                continue
            if day > as_of:
                out.append(
                    {
                        "code": "snapshot_item_after_as_of",
                        "kind": item.kind,
                        "id": item.id,
                        "name": item.name,
                        "field": key,
                        "date": day.isoformat(),
                        "as_of": as_of.isoformat(),
                    }
                )
    return out


# ---------------------------------------------------------------------------
# Freezing the quotes
# ---------------------------------------------------------------------------


def _item_date(item: PinnedItem, as_of: date) -> date:
    if item.kind in _OWN_DATE_KINDS:
        raw = item.payload.get("as_of_date")
        if isinstance(raw, str):
            try:
                return date.fromisoformat(raw[:10])
            except ValueError:
                return as_of
    return as_of


async def freeze_quotes(md_client: MdClient, items: list[PinnedItem], as_of: date) -> FrozenQuotes:
    """Resolve every quote the items reference (same client as pricing)."""

    wanted: dict[date, set[str]] = defaultdict(set)
    for item in items:
        _ids, quotes = references(item)
        if quotes:
            wanted[_item_date(item, as_of)].update(quotes)
    frozen: list[dict[str, Any]] = []
    unresolved: list[dict[str, Any]] = []
    for day, ids in sorted(wanted.items()):
        ordered = sorted(ids)
        for start in range(0, len(ordered), _MD_BATCH):
            batch = ordered[start : start + _MD_BATCH]
            try:
                results = await md_client.resolve_quotes(batch, day)
            except MdClientError as exc:
                raise map_md_client_error(
                    exc, canonical_id=",".join(batch[:5]), as_of=day.isoformat()
                ) from exc
            for rq in results:
                if rq.found and rq.value is not None:
                    frozen.append(
                        {
                            "canonical_id": rq.canonical_id,
                            "as_of": day,
                            "value": float(rq.value),
                            "source": rq.source_label or rq.source or rq.vendor_id,
                        }
                    )
                else:
                    stale = rq.stale_resolved_as_of
                    reason = (
                        f"stale (latest value {stale.date().isoformat()})"
                        if isinstance(stale, datetime)
                        else "not found"
                    )
                    unresolved.append(
                        {
                            "canonical_id": rq.canonical_id,
                            "as_of": day.isoformat(),
                            "reason": reason,
                        }
                    )
    return FrozenQuotes(quotes=frozen, unresolved=unresolved)


def fixing_series(items: list[PinnedItem]) -> list[str]:
    """The series the pinned indices read their fixings from (sorted, distinct)."""

    out: set[str] = set()
    for item in items:
        if item.kind != "index":
            continue
        body = item.payload.get("body")
        try:
            source = fixings_source_of(body if isinstance(body, dict) else None)
        except HTTPException:
            continue  # malformed: pricing with the index refuses it with the reason
        if source is not None:
            out.add(source.quote_id)
    return sorted(out)


async def freeze_fixings(
    md_client: MdClient, items: list[PinnedItem], as_of: date
) -> list[dict[str, Any]]:
    """Every value of the series the pinned indices read fixings from, up to ``as_of``.

    The window is the one pricing reads (``FIXINGS_LOOKBACK_DAYS``); values are
    stored as market data holds them (with their unit), converted at pricing.
    """

    start = window_start(as_of)
    rows: list[dict[str, Any]] = []
    for quote_id in fixing_series(items):
        try:
            points = await md_client.series_points(quote_id, start, as_of)
        except MdClientError as exc:
            raise map_md_client_error(exc, canonical_id=quote_id, as_of=as_of.isoformat()) from exc
        seen: set[date] = set()
        for p in points:
            if p.as_of in seen:
                continue
            seen.add(p.as_of)
            rows.append(
                {
                    "canonical_id": quote_id,
                    "fixing_date": p.as_of,
                    "value": float(p.value),
                    "units": p.units,
                    "source": p.source_label or p.source,
                }
            )
    return rows


# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------

_INSERT_ITEM = text(
    "INSERT INTO app.market_snapshot_items (snapshot_id, kind, entity_id, version, name) "
    "VALUES (CAST(:sid AS uuid), :kind, CAST(:id AS uuid), :version, :name)"
)
_INSERT_QUOTE = text(
    "INSERT INTO app.market_snapshot_quotes (snapshot_id, canonical_id, as_of, value, source) "
    "VALUES (CAST(:sid AS uuid), :canonical_id, :as_of, :value, :source)"
)
_INSERT_FIXING = text(
    "INSERT INTO app.market_snapshot_fixings "
    "(snapshot_id, canonical_id, fixing_date, value, units, source) "
    "VALUES (CAST(:sid AS uuid), :canonical_id, :fixing_date, :value, :units, :source)"
)


_FREEZE_SQL = text(
    "UPDATE app.market_snapshots SET status = 'frozen', frozen_at = now() "  # noqa: S608 -- static spec
    "WHERE id = CAST(:sid AS uuid) RETURNING "
    + ", ".join(
        f"{c}::text AS {c}" if c == "id" else c for c in MARKET_SNAPSHOTS_SPEC.projection_columns
    )
)


async def _write_quotes(conn: Any, snapshot_id: str, frozen: FrozenQuotes) -> None:  # noqa: ANN401
    if frozen.quotes:
        await conn.execute(_INSERT_QUOTE, [{"sid": snapshot_id, **q} for q in frozen.quotes])
    if frozen.fixings:
        await conn.execute(_INSERT_FIXING, [{"sid": snapshot_id, **f} for f in frozen.fixings])


async def create_snapshot(
    *,
    rw: AsyncEngine,
    ro: AsyncEngine,
    md_client: MdClient,
    owner_uid: str,
    name: str,
    as_of: date,
    scope_all: bool,
    refs: list[tuple[str, str, int | None]] | None,
    source: str,
    note: str | None,
    actor_uid: str | None,
    actor_email: str | None,
    change_reason: str | None,
) -> dict[str, Any]:
    """Choose the items, freeze their quotes and write the snapshot (one transaction)."""

    items = await choose_items(ro, owner_uid, scope_all=scope_all, refs=refs)
    frozen = await freeze_quotes(md_client, items, as_of)
    frozen.fixings = await freeze_fixings(md_client, items, as_of)
    repo = _repo(rw, ro)
    try:
        async with rw.begin() as conn:
            # Inserted ``building`` and frozen at the end of the same transaction:
            # no reader ever sees a half-written snapshot.
            row = await conn.execute(
                text(
                    "INSERT INTO app.market_snapshots "
                    "(owner_uid, name, as_of, status, source, note, unresolved_quotes, warnings) "
                    "VALUES (:uid, :name, :as_of, 'building', :source, :note, "
                    "CAST(:unresolved AS jsonb), CAST(:warnings AS jsonb)) "
                    "RETURNING id::text AS id"
                ),
                {
                    "uid": owner_uid,
                    "name": name,
                    "as_of": as_of,
                    "source": source,
                    "note": note,
                    "unresolved": _json(frozen.unresolved),
                    "warnings": _json(dated_after(items, as_of)),
                },
            )
            snapshot_id = str(row.mappings().one()["id"])
            if items:
                await conn.execute(
                    _INSERT_ITEM,
                    [
                        {
                            "sid": snapshot_id,
                            "kind": i.kind,
                            "id": i.id,
                            "version": i.version,
                            "name": i.name,
                        }
                        for i in items
                    ],
                )
            await _write_quotes(conn, snapshot_id, frozen)
            final = await conn.execute(
                _FREEZE_SQL,
                {"sid": snapshot_id},
            )
            await repo.write_version_in(
                conn,
                owner_uid=owner_uid,
                snapshot=dict(final.mappings().one()),
                change_type="create",
                actor_uid=actor_uid,
                actor_email=actor_email,
                change_reason=change_reason,
            )
    except IntegrityError as exc:
        message = str(exc.orig if exc.orig is not None else exc)
        if "uq_market_snapshots_owner_name_active" in message:
            raise NameConflictError(
                entity="market_snapshot", name=name, operation="create"
            ) from exc
        if "uq_market_snapshots_owner_eod_active" in message:
            raise NameConflictError(
                entity="end-of-day snapshot", name=as_of.isoformat(), operation="create"
            ) from exc
        raise
    return await read_snapshot(ro, owner_uid, snapshot_id, with_children=True)


async def refreeze_snapshot(
    *,
    rw: AsyncEngine,
    ro: AsyncEngine,
    md_client: MdClient,
    owner_uid: str,
    snapshot_id: str,
    actor_uid: str | None,
    actor_email: str | None,
    change_reason: str | None,
    expected_version: int | None,
) -> dict[str, Any]:
    """Re-resolve the quotes of the pinned items at the same ``as_of`` (items unchanged)."""

    head = await read_snapshot(ro, owner_uid, snapshot_id, with_children=False)
    as_of = head["as_of"]
    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT i.kind, i.entity_id::text AS id, i.version, i.name, v.payload "
                    "FROM app.market_snapshot_items AS i JOIN app.entity_versions AS v "
                    "ON v.entity_id = i.entity_id AND v.version_no = i.version "
                    "WHERE i.snapshot_id = CAST(:sid AS uuid) AND v.entity_type = CASE i.kind "
                    + " ".join(f"WHEN '{k}' THEN '{s.table}'" for k, s in ITEM_KINDS.items())
                    + " END"
                ),
                {"sid": snapshot_id},
            )
        ).mappings()
        items = [
            PinnedItem(
                kind=str(r["kind"]),
                id=str(r["id"]),
                version=int(r["version"]),
                name=r["name"],
                payload=dict(r["payload"] or {}),
            )
            for r in rows
        ]
    frozen = await freeze_quotes(md_client, items, as_of)
    frozen.fixings = await freeze_fixings(md_client, items, as_of)
    repo = _repo(rw, ro)
    async with rw.begin() as conn:
        await repo._check_expected_version(
            conn,
            owner_uid=owner_uid,
            resource_id=_uuid(snapshot_id),
            expected_version=expected_version,
        )
        await conn.execute(
            text("DELETE FROM app.market_snapshot_quotes WHERE snapshot_id = CAST(:sid AS uuid)"),
            {"sid": snapshot_id},
        )
        await conn.execute(
            text("DELETE FROM app.market_snapshot_fixings WHERE snapshot_id = CAST(:sid AS uuid)"),
            {"sid": snapshot_id},
        )
        await _write_quotes(conn, snapshot_id, frozen)
        updated = await repo.update_in(
            conn,
            owner_uid=owner_uid,
            resource_id=snapshot_id,
            updates={
                "status": "frozen",
                "frozen_at": datetime.now().astimezone(),
                "unresolved_quotes": frozen.unresolved,
            },
            actor_uid=actor_uid,
            actor_email=actor_email,
            change_reason=change_reason or "refreeze: quotes re-resolved at the same as_of",
        )
        if updated is None:
            raise NotFoundError(entity="market_snapshot", resource_id=snapshot_id)
    return await read_snapshot(ro, owner_uid, snapshot_id, with_children=True)


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------


async def counts(ro: AsyncEngine, ids: list[str]) -> dict[str, tuple[int, int, int]]:
    """``{snapshot id: (item count, quote count, fixing count)}``."""

    if not ids:
        return {}
    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT s.id::text AS id, "
                    "(SELECT count(*) FROM app.market_snapshot_items AS i "
                    " WHERE i.snapshot_id = s.id) AS items, "
                    "(SELECT count(*) FROM app.market_snapshot_quotes AS q "
                    " WHERE q.snapshot_id = s.id) AS quotes, "
                    "(SELECT count(*) FROM app.market_snapshot_fixings AS f "
                    " WHERE f.snapshot_id = s.id) AS fixings "
                    "FROM app.market_snapshots AS s WHERE s.id::text = ANY(:ids)"
                ),
                {"ids": ids},
            )
        ).mappings()
        return {str(r["id"]): (int(r["items"]), int(r["quotes"]), int(r["fixings"])) for r in rows}


async def list_items(
    ro: AsyncEngine, snapshot_id: str, *, kind: str | None, limit: int, offset: int
) -> list[dict[str, Any]]:
    where = "snapshot_id = CAST(:sid AS uuid)"
    binds: dict[str, Any] = {"sid": snapshot_id, "limit": limit, "offset": offset}
    if kind is not None:
        where += " AND kind = :kind"
        binds["kind"] = kind
    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT kind, entity_id::text AS id, version, name "  # noqa: S608
                    f"FROM app.market_snapshot_items WHERE {where} "
                    "ORDER BY kind, name NULLS LAST, entity_id LIMIT :limit OFFSET :offset"
                ),
                binds,
            )
        ).mappings()
        return [dict(r) for r in rows]


async def list_quotes(
    ro: AsyncEngine, snapshot_id: str, *, search: str | None, limit: int, offset: int
) -> list[dict[str, Any]]:
    where = "snapshot_id = CAST(:sid AS uuid)"
    binds: dict[str, Any] = {"sid": snapshot_id, "limit": limit, "offset": offset}
    if search:
        where += " AND canonical_id ILIKE :q ESCAPE '\\'"
        escaped = search.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        binds["q"] = f"%{escaped}%"
    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT canonical_id, as_of, value, source "  # noqa: S608
                    f"FROM app.market_snapshot_quotes WHERE {where} "
                    "ORDER BY canonical_id, as_of LIMIT :limit OFFSET :offset"
                ),
                binds,
            )
        ).mappings()
        return [dict(r) for r in rows]


async def list_fixing_series(ro: AsyncEngine, snapshot_id: str) -> list[dict[str, Any]]:
    """One line per frozen fixings series: ``{canonical_id, points, first, last}``."""

    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT canonical_id, count(*) AS points, min(fixing_date) AS first, "
                    "max(fixing_date) AS last FROM app.market_snapshot_fixings "
                    "WHERE snapshot_id = CAST(:sid AS uuid) GROUP BY canonical_id "
                    "ORDER BY canonical_id"
                ),
                {"sid": snapshot_id},
            )
        ).mappings()
        return [dict(r) for r in rows]


async def read_snapshot(
    ro: AsyncEngine, owner_uid: str, snapshot_id: str, *, with_children: bool
) -> dict[str, Any]:
    """The live snapshot row + counts (+ items and quotes when asked); 404 otherwise."""

    row = await _repo(ro=ro).get(owner_uid=owner_uid, resource_id=_uuid(snapshot_id))
    n_items, n_quotes, n_fixings = (await counts(ro, [str(row["id"])])).get(
        str(row["id"]), (0, 0, 0)
    )
    out = {**row, "item_count": n_items, "quote_count": n_quotes, "fixing_count": n_fixings}
    if with_children:
        out["fixing_series"] = await list_fixing_series(ro, str(row["id"]))
        out["items"] = await list_items(ro, str(row["id"]), kind=None, limit=100_000, offset=0)
        out["quotes"] = await list_quotes(
            ro, str(row["id"]), search=None, limit=1_000_000, offset=0
        )
    return out


def _uuid(value: str) -> uuid.UUID:
    try:
        return uuid.UUID(value)
    except ValueError as exc:
        raise NotFoundError(entity="market_snapshot", resource_id=value) from exc


def _json(value: Any) -> str:  # noqa: ANN401 -- JSON
    return json.dumps(value)


__all__ = [
    "FrozenQuotes",
    "PinnedItem",
    "choose_items",
    "counts",
    "create_snapshot",
    "fixing_series",
    "freeze_fixings",
    "freeze_quotes",
    "list_fixing_series",
    "list_items",
    "list_quotes",
    "read_snapshot",
    "references",
    "refreeze_snapshot",
]
