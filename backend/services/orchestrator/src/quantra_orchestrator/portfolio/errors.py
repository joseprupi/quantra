"""Typed errors of the portfolio routes (books, positions, market snapshots).

Each class pins a stable ``code`` token; the shared HTTPException handler
renders ``{error, code, request_id, details}``.
"""

from __future__ import annotations

from datetime import date
from typing import Any, Final

from fastapi import HTTPException, status

_SHOWN: Final[int] = 5


class _Coded(HTTPException):
    code: str = ""

    def __init__(
        self, status_code: int, message: str, details: list[dict[str, Any]] | None = None
    ) -> None:
        super().__init__(status_code=status_code, detail=message)
        self.details: list[dict[str, Any]] | None = details


class BookNotFoundError(_Coded):
    """404: the book is not one of the caller's live books."""

    code = "book_not_found"

    def __init__(self, book_id: str, *, field: str = "book_id") -> None:
        super().__init__(
            status.HTTP_404_NOT_FOUND,
            f"Book {book_id} not found.",
            [{"entity": "book", "id": book_id, "field": field}],
        )


class ParentBookNotFoundError(_Coded):
    """422: ``parent_book_id`` names no live book of the caller."""

    code = "parent_book_not_found"

    def __init__(self, parent_id: str) -> None:
        super().__init__(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"parent_book_id {parent_id} is not one of your books.",
            [{"field": "parent_book_id", "value": parent_id}],
        )


class BookCycleError(_Coded):
    """422: the new parent is the book itself or one of its sub-books."""

    code = "book_cycle"

    def __init__(self, *, book_id: str, parent_id: str) -> None:
        super().__init__(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            (
                f"Book {parent_id} is {book_id} itself or one of its sub-books; "
                "a book cannot be its own ancestor."
            ),
            [{"field": "parent_book_id", "book_id": book_id, "parent_book_id": parent_id}],
        )


class BookNotEmptyError(_Coded):
    """409: the book still holds positions or sub-books (delete with ``cascade=true``)."""

    code = "book_not_empty"

    def __init__(self, *, book_id: str, positions: int, child_books: int) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            (
                f"The book holds {positions} position(s) and {child_books} sub-book(s). "
                "Delete with cascade=true to delete them with it, or move them first."
            ),
            [{"book_id": book_id, "positions": positions, "child_books": child_books}],
        )


class TradeNotFoundError(_Coded):
    """404: one or more positions name a trade the caller does not have."""

    code = "trade_not_found"

    def __init__(self, missing: list[dict[str, Any]]) -> None:
        shown = ", ".join(f"{m['product_kind']} {m['trade_id']}" for m in missing[:_SHOWN])
        more = f" and {len(missing) - _SHOWN} more" if len(missing) > _SHOWN else ""
        super().__init__(
            status.HTTP_404_NOT_FOUND,
            f"Trade not found: {shown}{more}.",
            missing,
        )


class PositionExistsError(_Coded):
    """409: the book already holds the trade (one position per trade and book)."""

    code = "position_exists"

    def __init__(self, duplicates: list[dict[str, Any]]) -> None:
        shown = ", ".join(f"{d['product_kind']} {d['trade_id']}" for d in duplicates[:5])
        super().__init__(
            status.HTTP_409_CONFLICT,
            f"The book already holds: {shown}. Change the quantity of the existing position.",
            duplicates,
        )


class SnapshotItemNotFoundError(_Coded):
    """422: an explicit snapshot item (kind, id, version) does not exist for the caller."""

    code = "snapshot_item_not_found"

    def __init__(self, missing: list[dict[str, Any]]) -> None:
        shown = ", ".join(f"{m['kind']} {m['id']}" for m in missing[:5])
        super().__init__(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"Snapshot items not found: {shown}.",
            missing,
        )


class SnapshotMissingItemError(_Coded):
    """422: pricing with a market snapshot reads a market object the snapshot does not hold."""

    code = "snapshot_missing_item"

    def __init__(
        self, *, snapshot_id: str, snapshot_name: str, missing: list[dict[str, Any]]
    ) -> None:
        shown = ", ".join(f"{m['kind']} {m.get('name') or m['id']!r}" for m in missing[:5])
        super().__init__(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            (
                f"Market snapshot {snapshot_name!r} does not hold {shown}. Price without "
                "the snapshot, or build a snapshot that includes it."
            ),
            [{**m, "market_snapshot_id": snapshot_id} for m in missing],
        )


class MarketSnapshotNotFoundError(_Coded):
    """404: ``market_snapshot_id`` names no live snapshot of the caller."""

    code = "market_snapshot_not_found"

    def __init__(self, snapshot_id: str) -> None:
        super().__init__(
            status.HTTP_404_NOT_FOUND,
            f"Market snapshot {snapshot_id} not found.",
            [{"entity": "market_snapshot", "id": snapshot_id}],
        )


class MarketSnapshotNotFrozenError(_Coded):
    """409: the snapshot is still being built."""

    code = "market_snapshot_not_frozen"

    def __init__(self, snapshot_id: str) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            f"Market snapshot {snapshot_id} is still being built; retry when it is frozen.",
            [{"entity": "market_snapshot", "id": snapshot_id, "status": "building"}],
        )


class MarketSnapshotConflictError(_Coded):
    """422: a request names both a quote snapshot (``snapshot_id``) and a market snapshot."""

    code = "market_snapshot_conflict"

    def __init__(self) -> None:
        super().__init__(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            (
                "Send either snapshot_id (quote pins) or market_snapshot_id, not both: a "
                "market snapshot already fixes every quote the price reads."
            ),
            [{"fields": ["snapshot_id", "market_snapshot_id"]}],
        )


class MarketSnapshotAsOfError(_Coded):
    """422: the request's ``as_of`` is not the market snapshot's date."""

    code = "pricing_as_of_mismatch"

    def __init__(self, *, snapshot_id: str, name: str, snapshot_as_of: date, as_of: str) -> None:
        super().__init__(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            (
                f"Market snapshot {name!r} is as of {snapshot_as_of.isoformat()}; the request "
                f"has as_of = {as_of}. Price at the snapshot's date."
            ),
            [
                {
                    "entity": "market_snapshot",
                    "id": snapshot_id,
                    "name": name,
                    "reference_date": snapshot_as_of.isoformat(),
                    "as_of": as_of,
                    "rule": "pricing_as_of_mismatch",
                }
            ],
        )


__all__ = [
    "BookCycleError",
    "BookNotEmptyError",
    "BookNotFoundError",
    "MarketSnapshotAsOfError",
    "MarketSnapshotConflictError",
    "MarketSnapshotNotFoundError",
    "MarketSnapshotNotFrozenError",
    "ParentBookNotFoundError",
    "PositionExistsError",
    "SnapshotItemNotFoundError",
    "SnapshotMissingItemError",
    "TradeNotFoundError",
]
