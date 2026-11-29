"""What changed between two market snapshots (the context and factors of a P&L report).

An object is *changed* when it is pinned at another version in B, is only in
B (``added``) or only in A (``removed``), or keeps its version but one of the
quotes its content references (``quote_id`` / ``quote_ids``) froze at another
value (``quotes_moved``). The factor split prices one pass per changed object
present in B (``added``, ``changed``, ``quotes_moved``).
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_orchestrator.portfolio.errors import MarketSnapshotNotFoundError
from quantra_orchestrator.portfolio.kinds import ITEM_KINDS
from quantra_orchestrator.portfolio.snapshots import PinnedItem, references

_KIND_TABLES = ", ".join(f"('{k}', '{spec.table}')" for k, spec in ITEM_KINDS.items())
_ITEMS_SQL = (
    "SELECT i.kind, i.entity_id::text AS id, i.version, i.name, v.payload "  # noqa: S608
    "FROM app.market_snapshot_items AS i "
    f"JOIN (VALUES {_KIND_TABLES}) AS k(kind, tbl) ON k.kind = i.kind "
    "LEFT JOIN app.entity_versions AS v ON v.entity_type = k.tbl "
    "AND v.entity_id = i.entity_id AND v.version_no = i.version "
    "WHERE i.snapshot_id = CAST(:sid AS uuid)"
)
_SAMPLE = 10


@dataclass(slots=True)
class SnapshotContent:
    id: str
    name: str
    as_of: date
    content_hash: str | None
    items: dict[tuple[str, str], PinnedItem]
    # canonical id -> value (the value at the snapshot's as_of when it froze several dates)
    quotes: dict[str, float]

    def meta(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "as_of": self.as_of.isoformat(),
            "content_hash": self.content_hash,
            "item_count": len(self.items),
            "quote_count": len(self.quotes),
        }


async def load_content(
    ro: AsyncEngine, owner: str, snapshot_id: str, *, content_hash: str | None = None
) -> SnapshotContent:
    async with ro.connect() as conn:
        snap = (
            (
                await conn.execute(
                    text(
                        "SELECT id::text AS id, name, as_of FROM app.market_snapshots "
                        "WHERE id = CAST(:sid AS uuid) AND owner_uid = :owner"
                    ),
                    {"sid": snapshot_id, "owner": owner},
                )
            )
            .mappings()
            .one_or_none()
        )
        if snap is None:
            raise MarketSnapshotNotFoundError(snapshot_id)
        rows = (await conn.execute(text(_ITEMS_SQL), {"sid": snapshot_id})).mappings().all()
        quote_rows = (
            (
                await conn.execute(
                    text(
                        "SELECT canonical_id, as_of, value FROM app.market_snapshot_quotes "
                        "WHERE snapshot_id = CAST(:sid AS uuid)"
                    ),
                    {"sid": snapshot_id},
                )
            )
            .mappings()
            .all()
        )
    as_of: date = snap["as_of"]
    quotes: dict[str, float] = {}
    for q in sorted(quote_rows, key=lambda r: r["as_of"] == as_of):  # own date wins
        quotes[str(q["canonical_id"])] = float(q["value"])
    items = {
        (str(r["kind"]), str(r["id"])): PinnedItem(
            kind=str(r["kind"]),
            id=str(r["id"]),
            version=int(r["version"]),
            name=r["name"],
            payload=dict(r["payload"] or {}),
        )
        for r in rows
    }
    return SnapshotContent(
        id=str(snap["id"]),
        name=str(snap["name"]),
        as_of=as_of,
        content_hash=content_hash,
        items=items,
        quotes=quotes,
    )


def diff_snapshots(
    a: SnapshotContent,
    b: SnapshotContent,
    *,
    referenced: set[tuple[str, str]] | None = None,
) -> dict[str, Any]:
    """``{changes: [...], quotes_moved, quotes_compared}`` between A and B.

    Each change: ``{key, kind, id, name, change, version_a, version_b,
    quotes_moved, moved_quote_ids (sample), quote_ids (B's references),
    referenced}``. With ``referenced`` (the ``(kind, id)`` of the objects the
    book's trades read) only those changes are listed: a scope-all snapshot
    pins every object of the owner, most of them unrelated to the book.
    """

    moved_all = {
        cid for cid in set(a.quotes) | set(b.quotes) if a.quotes.get(cid) != b.quotes.get(cid)
    }
    changes: list[dict[str, Any]] = []
    kind_order = {k: i for i, k in enumerate(ITEM_KINDS)}
    for key in sorted(set(a.items) | set(b.items), key=lambda k: (kind_order.get(k[0], 99), k[1])):
        ia, ib = a.items.get(key), b.items.get(key)
        refs_a = references(ia)[1] if ia is not None else set()
        refs_b = references(ib)[1] if ib is not None else set()
        moved = sorted(c for c in refs_a | refs_b if c in moved_all)
        if referenced is not None and key not in referenced:
            continue
        if ia is None:
            change = "added"
        elif ib is None:
            change = "removed"
        elif ia.version != ib.version:
            change = "changed"
        elif moved:
            change = "quotes_moved"
        else:
            continue
        ref = ib if ib is not None else ia
        assert ref is not None  # nosec B101 -- one side exists
        changes.append(
            {
                "key": f"{key[0]}:{key[1]}",
                "kind": key[0],
                "id": key[1],
                "name": ref.name,
                "change": change,
                "version_a": ia.version if ia is not None else None,
                "version_b": ib.version if ib is not None else None,
                "quotes_moved": len(moved),
                "moved_quote_ids": moved[:_SAMPLE],
                "quote_ids": sorted(refs_b),
                "referenced": referenced is not None,
            }
        )
    return {
        "changes": changes,
        "quotes_moved": len(moved_all),
        "quotes_compared": len(set(a.quotes) | set(b.quotes)),
    }


# Kinds the roll pass already reads at B's version: an index holds the fixings
# published between the two dates (history, not market), without which a trade
# with a fixing between A and B cannot be priced at B's date.
ROLL_KINDS: frozenset[str] = frozenset({"index"})


def roll_overrides(diff: dict[str, Any]) -> list[dict[str, Any]]:
    """``[{kind, id, version}]`` the roll pass reads at B's version (the indices)."""

    return [
        {"kind": c["kind"], "id": c["id"], "version": c["version_b"]}
        for c in diff["changes"]
        if c["kind"] in ROLL_KINDS and c["change"] in ("added", "changed")
    ]


def factor_changes(diff: dict[str, Any]) -> list[dict[str, Any]]:
    """The changes a factor split prices (objects present in B, not already in the roll)."""

    return [
        c
        for c in diff["changes"]
        if c["change"] in ("added", "changed", "quotes_moved") and c["kind"] not in ROLL_KINDS
    ]


def factor_pin(
    change: dict[str, Any], snapshot_b_id: str, roll: list[dict[str, Any]] | None = None
) -> dict[str, Any]:
    """``runs.pin`` of the factor pass of one changed object (on top of the roll's overrides)."""

    overrides = list(roll or [])
    if change["change"] in ("added", "changed"):
        overrides.append(
            {"kind": change["kind"], "id": change["id"], "version": change["version_b"]}
        )
    pin: dict[str, Any] = {
        "factor": change["key"],
        "quotes_from": {"snapshot_id": snapshot_b_id, "canonical_ids": change["quote_ids"]},
        # As in the roll: the index fixings frozen in B.
        "fixings_from": snapshot_b_id,
    }
    if overrides:
        pin["overrides"] = overrides
    return pin


__all__ = [
    "ROLL_KINDS",
    "SnapshotContent",
    "diff_snapshots",
    "factor_changes",
    "factor_pin",
    "load_content",
    "roll_overrides",
]
