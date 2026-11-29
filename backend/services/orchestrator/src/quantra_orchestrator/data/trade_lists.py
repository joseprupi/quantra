"""Trade lists that hold tens of thousands of rows: filters, sorts, totals, books.

Shared by the list route of every product table (``GET /v1/swaps/ir``, ...),
the positions of a book (``GET /v1/books/{id}/positions``) and the trade
search (``GET /v1/trades/search``). Everything filters and sorts on the trade
summary columns the database keeps on each product table (migration 0025,
``app.trade_summary_fill``), never on the trade JSON, so every call is an
index scan bounded by the page size.

Filters (all optional, ANDed):

* ``q``: case-insensitive substring of the display name, trade ref, external
  id, counterparty, summary line (and a bond's ISIN / CUSIP), or the stored
  row name exactly (a portal save's route key); a row id (UUID) finds that
  trade, and a priced row's id the portal save pointing at it;
* ``book_id`` (+ ``include_sub_books``): trades with a live position in that
  book (or in a book below it);
* ``currency``; ``maturity_from`` / ``maturity_to`` (inclusive);
  ``created_from`` / ``created_to`` (inclusive, UTC days).
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta
from typing import Any, Final
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_orchestrator.data.schemas import BookRef

TOTAL_CAP: Final[int] = 100_000
"""Counts stop here: ``page.total`` is exact below, a lower bound at it."""

# Public sort key -> summary column.
TRADE_SORTS: Final[dict[str, str]] = {
    "name": "display_name",
    "created_at": "created_at",
    "updated_at": "updated_at",
    "maturity": "maturity_date",
    "notional": "notional",
    "currency": "currency",
    "trade_ref": "trade_ref",
    "trade_date": "trade_date",
}

_MAX_TREE_DEPTH: Final[int] = 64


def bad_query(name: str, message: str) -> HTTPException:
    """422 ``validation_error`` naming the query parameter."""

    exc = HTTPException(status_code=422, detail=f"{name} {message}.")
    exc.code = "validation_error"  # type: ignore[attr-defined]
    exc.details = [{"loc": ["query", name], "msg": message}]  # type: ignore[attr-defined]
    return exc


def parse_trade_sort(sort: str | None) -> tuple[str, bool] | None:
    """``(summary column, descending)`` for a trade-list ``sort`` value."""

    if sort is None or not sort.strip():
        return None
    descending = sort.startswith("-")
    key = sort.lstrip("-+").strip()
    if key not in TRADE_SORTS:
        raise bad_query(
            "sort", f"must be one of {', '.join(TRADE_SORTS)}, optionally prefixed with '-'"
        )
    return TRADE_SORTS[key], descending


def like_pattern(q: str) -> str:
    """``%q%`` for ``LIKE`` on the lower-cased search text, wildcards escaped."""

    escaped = q.strip().lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _as_uuid(value: str) -> UUID | None:
    try:
        return UUID(value.strip())
    except ValueError:
        return None


def normalise_currency(currency: str | None) -> str | None:
    if currency is None or not currency.strip():
        return None
    value = currency.strip().upper()
    if len(value) != 3 or not value.isalpha():  # noqa: PLR2004 -- ISO 4217 code length
        raise bad_query("currency", "must be a three-letter ISO currency code")
    return value


@dataclass(slots=True)
class TradeFilters:
    """The list filters of the shared contract (already validated)."""

    q: str | None = None
    book_ids: list[str] | None = None
    currency: str | None = None
    maturity_from: date | None = None
    maturity_to: date | None = None
    created_from: date | None = None
    created_to: date | None = None
    product_kind: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    def check(self) -> None:
        if self.maturity_from and self.maturity_to and self.maturity_from > self.maturity_to:
            raise bad_query("maturity_from", "must not be after maturity_to")
        if self.created_from and self.created_to and self.created_from > self.created_to:
            raise bad_query("created_from", "must not be after created_to")


def summary_where(
    filters: TradeFilters, *, alias: str = "t", prefix: str = "tf"
) -> tuple[list[str], dict[str, Any]]:
    """SQL conditions on the summary columns of ``alias`` (no book filter)."""

    clauses: list[str] = []
    binds: dict[str, Any] = {}
    if filters.q is not None and filters.q.strip():
        row_id = _as_uuid(filters.q)
        if row_id is not None:
            # An id: the row itself, or the portal save whose priced row it is.
            clauses.append(
                f"({alias}.id = CAST(:{prefix}_qid AS uuid) "
                f"OR {alias}.priced_row_id = CAST(:{prefix}_qid AS uuid))"
            )
            binds[f"{prefix}_qid"] = str(row_id)
        else:
            # Also the stored row name, exactly: a portal save's route key
            # (the product page finds the trade it opens by it).
            clauses.append(
                f"({alias}.search_text LIKE :{prefix}_q OR {alias}.name = :{prefix}_qname)"
            )
            binds[f"{prefix}_q"] = like_pattern(filters.q)
            binds[f"{prefix}_qname"] = filters.q.strip()
    if filters.currency is not None:
        clauses.append(f"{alias}.currency = :{prefix}_ccy")
        binds[f"{prefix}_ccy"] = filters.currency
    if filters.maturity_from is not None:
        clauses.append(f"{alias}.maturity_date >= :{prefix}_mf")
        binds[f"{prefix}_mf"] = filters.maturity_from
    if filters.maturity_to is not None:
        clauses.append(f"{alias}.maturity_date <= :{prefix}_mt")
        binds[f"{prefix}_mt"] = filters.maturity_to
    if filters.created_from is not None:
        clauses.append(f"{alias}.created_at >= :{prefix}_cf")
        binds[f"{prefix}_cf"] = datetime.combine(filters.created_from, time.min, tzinfo=UTC)
    if filters.created_to is not None:
        clauses.append(f"{alias}.created_at < :{prefix}_ct")
        binds[f"{prefix}_ct"] = datetime.combine(
            filters.created_to + timedelta(days=1), time.min, tzinfo=UTC
        )
    return clauses, binds


def trade_where(
    filters: TradeFilters, *, product_kind: str
) -> tuple[tuple[str, ...], dict[str, Any]]:
    """Conditions for a product table's list (alias ``t``), book filter included."""

    clauses, binds = summary_where(filters)
    if filters.book_ids is not None:
        clauses.append(
            "EXISTS (SELECT 1 FROM app.positions AS p "
            "WHERE p.trade_id = t.id AND p.product_kind = :tf_kind "
            "AND p.owner_uid = t.owner_uid AND p.deleted_at IS NULL "
            "AND p.book_id = ANY(CAST(:tf_books AS uuid[])))"
        )
        binds["tf_kind"] = product_kind
        binds["tf_books"] = filters.book_ids
    return tuple(clauses), binds


async def book_scope(
    ro: AsyncEngine, owner_uid: str, book_id: UUID, *, include_sub_books: bool
) -> list[str] | None:
    """The live book ids a ``book_id`` filter covers; ``None`` if the book is not live."""

    async with ro.connect() as conn:
        exists = (
            await conn.execute(
                text(
                    "SELECT 1 FROM app.books WHERE id = CAST(:id AS uuid) "
                    "AND owner_uid = :uid AND deleted_at IS NULL"
                ),
                {"id": str(book_id), "uid": owner_uid},
            )
        ).first()
        if exists is None:
            return None
        if not include_sub_books:
            return [str(book_id)]
        rows = (
            (
                await conn.execute(
                    text(
                        "WITH RECURSIVE down(id, depth) AS ("
                        " SELECT CAST(:book AS uuid), 0"
                        " UNION ALL"
                        " SELECT b.id, down.depth + 1 FROM app.books AS b JOIN down"
                        " ON b.parent_book_id = down.id"
                        " WHERE b.owner_uid = :uid AND b.deleted_at IS NULL AND down.depth < :max"
                        ") SELECT DISTINCT id::text AS id FROM down"
                    ),
                    {"book": str(book_id), "uid": owner_uid, "max": _MAX_TREE_DEPTH},
                )
            )
            .mappings()
            .all()
        )
        return [str(r["id"]) for r in rows]


async def books_of_trades(
    ro: AsyncEngine, owner_uid: str, refs: Sequence[tuple[str, str]]
) -> dict[tuple[str, str], list[BookRef]]:
    """``{(product_kind, trade id): live books holding it}`` (one query per kind)."""

    by_kind: dict[str, list[str]] = defaultdict(list)
    for kind, trade_id in refs:
        by_kind[kind].append(trade_id)
    out: dict[tuple[str, str], list[BookRef]] = defaultdict(list)
    if not by_kind:
        return out
    async with ro.connect() as conn:
        for kind, ids in by_kind.items():
            result = await conn.execute(
                text(
                    "SELECT p.trade_id::text AS trade_id, b.id AS book_id, b.name AS book_name "
                    "FROM app.positions AS p JOIN app.books AS b ON b.id = p.book_id "
                    "WHERE p.owner_uid = :uid AND p.deleted_at IS NULL AND b.deleted_at IS NULL "
                    "AND p.product_kind = :kind AND p.trade_id = ANY(CAST(:ids AS uuid[])) "
                    "ORDER BY b.name"
                ),
                {"uid": owner_uid, "kind": kind, "ids": ids},
            )
            for r in result.mappings().all():
                out[(kind, str(r["trade_id"]))].append(
                    BookRef(id=r["book_id"], name=str(r["book_name"]))
                )
    return out


__all__ = [
    "TOTAL_CAP",
    "TRADE_SORTS",
    "TradeFilters",
    "bad_query",
    "book_scope",
    "books_of_trades",
    "like_pattern",
    "normalise_currency",
    "parse_trade_sort",
    "summary_where",
    "trade_where",
]
