"""Does a market snapshot hold every market object a book's trades read?

A trade priced on a snapshot reads every market object it references at the
version the snapshot pins; one the snapshot does not hold is refused
(``snapshot_missing_item``). A snapshot built before the objects a book
uses were created (a fresh install's first end-of-day snapshot, built before
the example books were seeded) therefore refuses the whole book. This module
works out, before a run is queued, which objects that would be:

1. the positions in scope (the book and, by default, the books below it) and
   the row each prices (a portal save's record points at its priced row,
   ``request.appId``);
2. the market objects each trade references by id: every UUID in the priced
   row's request that is a live market object of the owner (curves, curve
   sets, indices, vol surfaces, swaption models, credit curves, FX spots,
   commodity curves and spot prices), plus, transitively, what those objects
   reference (a curve set's curves, a basis curve's base), read off their
   current versions;
3. against a snapshot: the objects it does not pin, and for each the number of
   positions that read it.

Trades sharing a market (the same ``pricing`` block and the keys an assembler
reads, :func:`~quantra_orchestrator.runs.products.market_key`) are walked
once. An object a trade names by something other than its id is not seen;
the run's own refusal (``snapshot_missing_item``) stays the backstop.
"""

from __future__ import annotations

import json
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_orchestrator.portfolio.kinds import ITEM_KINDS, PRODUCT_KINDS
from quantra_orchestrator.portfolio.snapshots import PinnedItem, _latest, references

_CHUNK = 5000
_MAX_ROUNDS = 16
_BOOK_SCOPE = (
    "WITH RECURSIVE scope(id, depth) AS ("
    "  SELECT b.id, 0 FROM app.books AS b "
    "  WHERE b.id = CAST(:book_id AS uuid) AND b.owner_uid = :owner AND b.deleted_at IS NULL "
    "  UNION ALL "
    "  SELECT c.id, scope.depth + 1 FROM app.books AS c JOIN scope ON c.parent_book_id = scope.id "
    "  WHERE :sub AND c.owner_uid = :owner AND c.deleted_at IS NULL AND scope.depth < 64"
    ") "
)
_POSITIONS_SQL = (
    _BOOK_SCOPE  # noqa: S608 -- fixed SQL text, values are binds
    + "SELECT p.product_kind, p.trade_id::text FROM app.positions AS p "
    "JOIN scope ON scope.id = p.book_id "
    "WHERE p.owner_uid = :owner AND p.deleted_at IS NULL "
    "AND (CAST(:pids AS uuid[]) IS NULL OR p.id = ANY(CAST(:pids AS uuid[])))"
)
# Keys an assembler reads besides ``pricing`` (the runner's market grouping).
_MARKET_KEYS = (
    "pricing",
    "index_id",
    "indexId",
    "index",
    "indices",
    "swap_indices",
    "swapIndices",
    "use_same_curve",
    "useSameCurve",
    "curve_set_id",
    "curveSetId",
    "curves",
    "snapshot_id",
)
_BATCH_KINDS = frozenset({"swaps_ir", "swaptions", "bonds_fixed", "bonds_floating", "cds"})


@dataclass(slots=True)
class Requirements:
    """What a set of positions reads: positions, and per market object the positions."""

    positions: int = 0
    # (kind, id) -> {"name": ..., "positions": count}
    objects: dict[tuple[str, str], dict[str, Any]] = field(default_factory=dict)
    # one entry per group of positions sharing their objects: (count, keys)
    groups: list[tuple[int, frozenset[tuple[str, str]]]] = field(default_factory=list)


def _uuids(value: Any) -> set[str]:  # noqa: ANN401 -- JSON
    ids, _quotes = references(PinnedItem(kind="", id="", version=0, name=None, payload=value))
    return ids


def _group_key(kind: str, request: dict[str, Any]) -> str:
    if kind in _BATCH_KINDS:
        picked = {k: request[k] for k in _MARKET_KEYS if k in request}
        return kind + "|" + json.dumps(picked, sort_keys=True, default=str)
    return kind + "|" + json.dumps(request, sort_keys=True, default=str)


async def _priced_requests(
    ro: AsyncEngine, owner: str, kind: str, trade_ids: Sequence[str]
) -> list[dict[str, Any]]:
    """The priced rows' requests (a record's ``appId`` followed), one per trade id."""

    out: list[dict[str, Any]] = []
    if kind == "commodity_swaps":
        sql = (
            "SELECT to_jsonb(t) - 'id' - 'owner_uid' AS req FROM app.commodity_swaps AS t "
            "WHERE t.owner_uid = :owner AND t.id = ANY(CAST(:ids AS uuid[]))"
        )
    else:
        sql = (
            f"SELECT CASE WHEN t.request->>'__wrapper__' = 'true' THEN "  # noqa: S608
            f"  (SELECT p.request FROM app.{kind} AS p WHERE p.owner_uid = t.owner_uid "
            "   AND p.id = CASE WHEN t.request->>'appId' ~ "
            "     '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' "
            "     THEN CAST(t.request->>'appId' AS uuid) END) "
            "ELSE t.request END AS req "
            f"FROM app.{kind} AS t WHERE t.owner_uid = :owner AND t.id = ANY(CAST(:ids AS uuid[]))"
        )
    async with ro.connect() as conn:
        for i in range(0, len(trade_ids), _CHUNK):
            rows = (
                await conn.execute(
                    text(sql), {"owner": owner, "ids": list(trade_ids[i : i + _CHUNK])}
                )
            ).all()
            out.extend(r[0] if isinstance(r[0], dict) else {} for r in rows)
    return out


async def _market_objects(
    ro: AsyncEngine, owner: str, ids: set[str]
) -> tuple[dict[str, PinnedItem], dict[str, set[str]]]:
    """``(id -> live object, id -> ids its content references)``, closed transitively."""

    found: dict[str, PinnedItem] = {}
    children: dict[str, set[str]] = {}
    frontier = set(ids)
    rounds = 0
    async with ro.connect() as conn:
        while frontier and rounds < _MAX_ROUNDS:
            rounds += 1
            added: list[PinnedItem] = []
            for kind in ITEM_KINDS:
                added.extend(await _latest(conn, kind, owner, sorted(frontier)))
            new: set[str] = set()
            for item in added:
                found[item.id] = item
                children[item.id] = references(item)[0]
                new |= children[item.id]
            frontier = new - set(found) - frontier
    return found, children


async def requirements(
    ro: AsyncEngine,
    owner: str,
    book_id: str,
    *,
    include_sub_books: bool = True,
    position_ids: Sequence[str] | None = None,
) -> Requirements:
    """The market objects the book's positions (or a subset of them) read."""

    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(_POSITIONS_SQL),
                {
                    "book_id": book_id,
                    "owner": owner,
                    "sub": include_sub_books,
                    "pids": list(position_ids) if position_ids is not None else None,
                },
            )
        ).all()
    by_kind: dict[str, list[str]] = defaultdict(list)
    for kind, trade_id in rows:
        if kind in PRODUCT_KINDS:
            by_kind[str(kind)].append(str(trade_id))
    group_count: dict[str, int] = defaultdict(int)
    group_refs: dict[str, set[str]] = {}
    for kind, trade_ids in by_kind.items():
        for request in await _priced_requests(ro, owner, kind, trade_ids):
            key = _group_key(kind, request)
            group_count[key] += 1
            if key not in group_refs:
                group_refs[key] = _uuids(request)
    every = set().union(*group_refs.values()) if group_refs else set()
    found, children = await _market_objects(ro, owner, every)

    closure_memo: dict[str, frozenset[str]] = {}

    def closure(obj: str, seen: frozenset[str] = frozenset()) -> frozenset[str]:
        if obj in closure_memo:
            return closure_memo[obj]
        out = {obj}
        for child in children.get(obj, set()):
            if child in found and child not in seen:
                out |= closure(child, seen | {obj})
        closure_memo[obj] = frozenset(out)
        return closure_memo[obj]

    req = Requirements(positions=len(rows))
    for key, refs in group_refs.items():
        objs: set[str] = set()
        for ref in refs:
            if ref in found:
                objs |= closure(ref)
        keys = frozenset((found[o].kind, o) for o in objs)
        n = group_count[key]
        req.groups.append((n, keys))
        for kind, obj in keys:
            entry = req.objects.setdefault((kind, obj), {"name": found[obj].name, "positions": 0})
            entry["positions"] += n
    return req


async def snapshot_items(ro: AsyncEngine, snapshot_id: str) -> set[tuple[str, str]]:
    async with ro.connect() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT kind, entity_id::text FROM app.market_snapshot_items "
                    "WHERE snapshot_id = CAST(:id AS uuid)"
                ),
                {"id": snapshot_id},
            )
        ).all()
    return {(str(r[0]), str(r[1])) for r in rows}


def coverage(req: Requirements, pinned: set[tuple[str, str]]) -> dict[str, Any]:
    """``{positions, covered, complete, missing_items[]}`` of a snapshot's items."""

    missing = {k: v for k, v in req.objects.items() if k not in pinned}
    uncovered = sum(n for n, keys in req.groups if any(k in missing for k in keys))
    return {
        "positions": req.positions,
        "covered": req.positions - uncovered,
        "complete": not missing,
        "missing_items": [
            {"kind": kind, "id": obj, "name": v["name"], "positions": v["positions"]}
            for (kind, obj), v in sorted(missing.items(), key=lambda kv: -kv[1]["positions"])
        ],
    }


def required_items_json(req: Requirements) -> str:
    """The required ``(kind, id)`` pairs as JSON rows (the snapshot list filter)."""

    return json.dumps([{"kind": k, "id": i} for (k, i) in sorted(req.objects)])


__all__ = [
    "Requirements",
    "coverage",
    "required_items_json",
    "requirements",
    "snapshot_items",
]
