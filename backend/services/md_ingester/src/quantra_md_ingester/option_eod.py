"""Loader for an end-of-day option quote file (``md.option_eod_quotes``).

Input: a CSV with one row per (underlying, quote date, root, expiry,
strike, type) and a header holding every name in :data:`COLUMNS` (the
layout of a common vendor end-of-day export).
Such files are usually licensed: the target table (migration ``md/0011``)
has no catalog entry, no view and no public route, and is readable only by
the optional ``option_quotes_ro`` role. Nothing here writes
``canonical_ids``.

Idempotency: ``md_rw`` may not SELECT the price columns, so the loader does
not use ``INSERT ... ON CONFLICT DO UPDATE`` (which needs SELECT on every
``EXCLUDED`` column). It replaces the file's ``(quote_date,
underlying_symbol)`` slices instead: DELETE then INSERT in one transaction.
Re-loading the same file yields the same rows.
"""

from __future__ import annotations

import csv
from collections import Counter
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Final

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

TABLE: Final[str] = "md.option_eod_quotes"

COLUMNS: Final[tuple[str, ...]] = (
    "underlying_symbol",
    "quote_date",
    "root",
    "expiration",
    "strike",
    "option_type",
    "open",
    "high",
    "low",
    "close",
    "trade_volume",
    "bid_size_1545",
    "bid_1545",
    "ask_size_1545",
    "ask_1545",
    "underlying_bid_1545",
    "underlying_ask_1545",
    "bid_size_eod",
    "bid_eod",
    "ask_size_eod",
    "ask_eod",
    "underlying_bid_eod",
    "underlying_ask_eod",
    "vwap",
    "open_interest",
    "delivery_code",
)
_DATE_COLS: Final[frozenset[str]] = frozenset({"quote_date", "expiration"})
_INT_COLS: Final[frozenset[str]] = frozenset(
    {
        "trade_volume",
        "bid_size_1545",
        "ask_size_1545",
        "bid_size_eod",
        "ask_size_eod",
        "open_interest",
    }
)
_TEXT_COLS: Final[frozenset[str]] = frozenset(
    {"underlying_symbol", "root", "option_type", "delivery_code"}
)
_BATCH: Final[int] = 5000


class OptionEodFileError(ValueError):
    """The file is not a loadable option end-of-day file."""


@dataclass(slots=True)
class OptionEodLoadResult:
    file: str
    quote_dates: list[str]
    rows: int
    rows_per_underlying: dict[str, int] = field(default_factory=dict)
    deleted_before_insert: int = 0
    dry_run: bool = False


CellValue = str | date | int | Decimal | None


def _convert(column: str, raw: str, line: int) -> CellValue:
    value = raw.strip()
    if column in _TEXT_COLS:
        if column == "delivery_code":
            return value or None
        if not value:
            msg = f"line {line}: empty {column}"
            raise OptionEodFileError(msg)
        return value
    if value == "":
        if column in {"strike"}:
            msg = f"line {line}: empty strike"
            raise OptionEodFileError(msg)
        return None
    try:
        if column in _DATE_COLS:
            return date.fromisoformat(value)
        if column in _INT_COLS:
            return int(Decimal(value))
        return Decimal(value)
    except (ValueError, InvalidOperation) as exc:
        msg = f"line {line}: bad {column} value {value!r}"
        raise OptionEodFileError(msg) from exc


def parse_option_eod_csv(path: Path) -> Iterator[dict[str, Any]]:
    """Yield typed row dicts (keys = :data:`COLUMNS`) from an option EOD CSV."""

    with path.open(newline="", encoding="utf-8-sig") as fh:
        reader = csv.DictReader(fh)
        header = [h.strip() for h in (reader.fieldnames or [])]
        missing = [c for c in COLUMNS if c not in header]
        if missing:
            msg = f"{path.name}: missing columns {missing}"
            raise OptionEodFileError(msg)
        for line, raw in enumerate(reader, start=2):
            clean = {(k or "").strip(): (v or "") for k, v in raw.items()}
            row = {c: _convert(c, clean[c], line) for c in COLUMNS}
            if row["option_type"] not in ("C", "P"):
                msg = f"line {line}: option_type must be C or P, got {row['option_type']!r}"
                raise OptionEodFileError(msg)
            yield row


_DELETE_SQL: Final[str] = (
    f"DELETE FROM {TABLE} "  # noqa: S608 - constant table name
    "WHERE quote_date = :quote_date AND underlying_symbol = :underlying_symbol"
)
_INSERT_SQL: Final[str] = (
    f"INSERT INTO {TABLE} ({', '.join(COLUMNS)}, order_ref) "  # noqa: S608
    f"VALUES ({', '.join(':' + c for c in COLUMNS)}, :order_ref)"
)


async def load_option_eod_file(
    *,
    engine: AsyncEngine | None,
    path: Path,
    order_ref: str | None,
    allow_multi_day: bool = False,
    dry_run: bool = False,
) -> OptionEodLoadResult:
    """Parse ``path`` and replace its ``(quote_date, underlying)`` slices."""

    rows = list(parse_option_eod_csv(path))
    if not rows:
        msg = f"{path.name}: no data rows"
        raise OptionEodFileError(msg)
    dates = sorted({r["quote_date"] for r in rows})
    if len(dates) > 1 and not allow_multi_day:
        msg = (
            f"{path.name}: rows carry {len(dates)} quote_dates "
            f"({', '.join(d.isoformat() for d in dates)}); pass --allow-multi-day"
        )
        raise OptionEodFileError(msg)
    per_underlying = Counter(r["underlying_symbol"] for r in rows)
    keys = Counter(
        (
            r["underlying_symbol"],
            r["quote_date"],
            r["root"],
            r["expiration"],
            r["strike"],
            r["option_type"],
        )
        for r in rows
    )
    dupes = [k for k, n in keys.items() if n > 1]
    if dupes:
        msg = f"{path.name}: {len(dupes)} duplicate primary keys, first {dupes[0]}"
        raise OptionEodFileError(msg)

    result = OptionEodLoadResult(
        file=str(path),
        quote_dates=[d.isoformat() for d in dates],
        rows=len(rows),
        rows_per_underlying=dict(sorted(per_underlying.items())),
        dry_run=dry_run,
    )
    if dry_run:
        return result
    if engine is None:
        msg = "engine is required unless dry_run"
        raise ValueError(msg)

    slices = sorted({(r["quote_date"], r["underlying_symbol"]) for r in rows})
    for r in rows:
        r["order_ref"] = order_ref
    async with engine.begin() as conn:
        deleted = 0
        for quote_date, underlying in slices:
            res = await conn.execute(
                text(_DELETE_SQL),
                {"quote_date": quote_date, "underlying_symbol": underlying},
            )
            deleted += res.rowcount or 0
        for batch in _batches(rows, _BATCH):
            await conn.execute(text(_INSERT_SQL), list(batch))
    result.deleted_before_insert = deleted
    return result


def _batches(rows: Sequence[dict[str, Any]], size: int) -> Iterator[Sequence[dict[str, Any]]]:
    for i in range(0, len(rows), size):
        yield rows[i : i + size]


__all__ = [
    "COLUMNS",
    "TABLE",
    "OptionEodFileError",
    "OptionEodLoadResult",
    "load_option_eod_file",
    "parse_option_eod_csv",
]
