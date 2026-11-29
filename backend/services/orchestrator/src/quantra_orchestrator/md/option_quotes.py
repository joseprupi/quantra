"""Option quote rows → the engine's ``OptionQuoteSheet`` (no pricing, no fitting).

The mapping is the engine's own option EOD converter (under
``tools/option_quotes/`` in the engine repo) ported line for line so a
sheet built here is the sheet the engine tool would write from the same rows:

* one sheet line per (expiry, strike), call and put side by side;
* ``snapshot`` ``eod`` reads ``bid_eod`` / ``ask_eod``, ``1545`` reads
  ``bid_1545`` / ``ask_1545``;
* volume (``trade_volume``) and open interest per side when present;
* the spot is the mid of the FIRST row's underlying bid / ask of the snapshot
  (``1545``: ``active_underlying_price_1545`` first, then the 15:45 mid, then
  the EOD mid) unless the caller gives one; when the file has none (the
  export carries 0 for ``^NDX`` / ``^RUT`` / ``^DJX``) :class:`SpotUnavailableError` lets the
  table route fall back to the stored index close
  (:mod:`quantra_orchestrator.md.index_closes`). ``source.spot_from`` names the
  origin: ``given`` | ``file_bid_ask_mid`` (``file_bid_ask_mid_1545``,
  ``file_active_underlying_price_1545``) | ``index_close:<series>@<date>``;
* several roots (monthlies and weeklies settle differently) must be narrowed
  with ``root``; several quote dates with ``quote_date``;
* ``option_style`` is European (index options).

Two inputs share it: rows read from ``md.option_eod_quotes`` (licensed, see
:mod:`quantra_orchestrator.api.option_quotes`) and a pasted CSV in the
converter's input format. Column names are matched like the converter does
(lower-cased, spaces / dashes / dots / slashes → underscores, the accepted
variants in :data:`COLUMN_CANDIDATES`).

One addition the converter does not have: ``min_days_to_expiry`` drops the
expiries closer than that many calendar days to the quote date (a 0DTE line
carries no information a surface can use). Reported in ``source``.
"""

from __future__ import annotations

import csv
import io
import math
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Final

COLUMN_CANDIDATES: Final[dict[str, tuple[str, ...]]] = {
    "underlying_symbol": ("underlying_symbol", "underlying", "symbol", "ticker"),
    "quote_date": ("quote_date", "quotedate", "date", "trade_date", "as_of"),
    "root": ("root", "option_root", "symbol_root", "class"),
    "expiration": (
        "expiration",
        "expiry",
        "expiration_date",
        "expiry_date",
        "exdate",
        "maturity",
    ),
    "strike": ("strike", "strike_price", "k"),
    "option_type": (
        "option_type",
        "type",
        "cp",
        "call_put",
        "putcall",
        "put_call",
        "right",
        "cp_flag",
        "callput",
    ),
    "trade_volume": ("trade_volume", "volume", "total_volume", "vol"),
    "open_interest": ("open_interest", "oi", "openinterest"),
    "bid_eod": ("bid_eod", "eod_bid", "bid", "bid_price"),
    "ask_eod": ("ask_eod", "eod_ask", "ask", "ask_price"),
    "bid_1545": ("bid_1545", "bid_15_45", "bid1545"),
    "ask_1545": ("ask_1545", "ask_15_45", "ask1545"),
    "underlying_bid_eod": ("underlying_bid_eod", "underlying_bid"),
    "underlying_ask_eod": ("underlying_ask_eod", "underlying_ask"),
    "underlying_bid_1545": ("underlying_bid_1545",),
    "underlying_ask_1545": ("underlying_ask_1545",),
    "active_underlying_price_1545": (
        "active_underlying_price_1545",
        "active_underlying_price",
        "underlying_price_1545",
        "underlying_price",
        "underlying_close",
        "close_underlying",
    ),
}

SNAPSHOTS: Final[tuple[str, ...]] = ("eod", "1545")
_CALL_VALUES: Final[frozenset[str]] = frozenset({"c", "call", "calls"})
_PUT_VALUES: Final[frozenset[str]] = frozenset({"p", "put", "puts"})
_DATE_FORMATS: Final[tuple[str, ...]] = ("%Y-%m-%d", "%m/%d/%Y", "%Y%m%d", "%d-%b-%Y", "%Y/%m/%d")


class SheetBuildError(ValueError):
    """The rows cannot be turned into a sheet; the message says what to change.

    ``details`` names the offending input lines when known (pasted CSV:
    ``[{"line": <1-based CSV line>, "reason": ...}]``).
    """

    def __init__(self, message: str, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(message)
        self.details: list[dict[str, Any]] = list(details or [])


class SpotUnavailableError(SheetBuildError):
    """No spot given and the rows carry no usable underlying price."""


SPOT_GIVEN: Final[str] = "given"
#: Hidden row key carrying the 1-based CSV line of a pasted row.
LINE_KEY: Final[str] = "__line__"
#: How many skipped lines a sheet's ``source`` lists (the count is always exact).
MAX_REPORTED_LINES: Final[int] = 50
SPOT_FILE_MID: Final[str] = "file_bid_ask_mid"


@dataclass(frozen=True, slots=True)
class BuiltSheet:
    """A sheet ready for the engine plus the provenance the portal shows."""

    as_of_date: str
    spot: dict[str, Any]
    sheet: dict[str, Any]
    source: dict[str, Any]

    def as_dict(self) -> dict[str, Any]:
        return {
            "as_of_date": self.as_of_date,
            "spot": self.spot,
            "sheet": self.sheet,
            "source": self.source,
        }


def normalize(name: str) -> str:
    return (
        name.strip().lower().replace(" ", "_").replace("-", "_").replace(".", "_").replace("/", "_")
    )


def resolve_columns(header: Iterable[str]) -> dict[str, str]:
    """``{canonical: actual header}`` for every canonical column found."""

    norm = {normalize(h): h for h in header}
    found: dict[str, str] = {}
    for canonical, candidates in COLUMN_CANDIDATES.items():
        for cand in candidates:
            if cand in norm:
                found[canonical] = norm[cand]
                break
    return found


def parse_date(text: object) -> str:
    if isinstance(text, datetime):
        return text.date().isoformat()
    if isinstance(text, date):
        return text.isoformat()
    raw = str(text).strip()
    for fmt in _DATE_FORMATS:
        try:
            return datetime.strptime(raw, fmt).date().isoformat()
        except ValueError:
            continue
    msg = f"unrecognised date {raw!r}"
    raise ValueError(msg)


def parse_float(text: object) -> float | None:
    """A cell as a float; blank / NA / NaN cells are ``None``.

    ``inf`` and values that overflow (``1e999``) raise ``ValueError``: they
    are not prices and cannot be stored as JSON.
    """

    if text is None:
        return None
    raw = str(text).strip()
    if raw == "" or raw.lower() in ("na", "nan", "null", "none"):
        return None
    value = float(raw)
    if not math.isfinite(value):
        msg = f"{raw!r} is not a finite number"
        raise ValueError(msg)
    return value


# Generated sheets carry round-off such as -4e-13 for a worthless option; the
# engine's own converter keeps those, so only values below this are refused.
_NEGATIVE_TOLERANCE: Final[float] = -1e-9

_PRICE_FIELDS: Final[tuple[str, ...]] = (
    "call_bid",
    "call_ask",
    "put_bid",
    "put_ask",
    "call_volume",
    "put_volume",
    "call_open_interest",
    "put_open_interest",
)


def validate_quote_lines(sheet: Mapping[str, Any]) -> list[dict[str, Any]]:
    """Per-line problems of an ``OptionQuoteSheet`` (``line`` = 1-based quote index).

    Checks what the engine schema does not: ISO expiry dates, a finite
    positive strike, finite non-negative bids / asks / volumes. Returns at
    most ``MAX_REPORTED_LINES`` problems; an empty list means the lines are
    usable.
    """

    quotes = sheet.get("quotes")
    if not isinstance(quotes, list):
        return []
    problems: list[dict[str, Any]] = []
    for i, q in enumerate(quotes, start=1):
        reason = _line_problem(q)
        if reason is not None:
            problems.append({"line": i, "reason": reason})
            if len(problems) >= MAX_REPORTED_LINES:
                break
    return problems


def _line_problem(q: object) -> str | None:
    if not isinstance(q, Mapping):
        return "not a quote object"
    try:
        date.fromisoformat(str(q.get("expiry"))[:10])
    except ValueError:
        return f"expiry {q.get('expiry')!r} is not a YYYY-MM-DD date"
    strike = q.get("strike")
    if not (
        isinstance(strike, (int, float))
        and not isinstance(strike, bool)
        and math.isfinite(strike)
        and strike > 0
    ):
        return f"strike {strike!r} is not a positive number"
    for name in _PRICE_FIELDS:
        value = q.get(name)
        if value is None:
            continue
        if (
            not isinstance(value, (int, float))
            or isinstance(value, bool)
            or not math.isfinite(value)
            or value < _NEGATIVE_TOLERANCE
        ):
            return f"{name} {value!r} is not a finite non-negative number"
    return None


def _cell(row: Mapping[str, Any], column: str | None) -> object:
    return row.get(column) if column is not None else None


def _mid(row: Mapping[str, Any], bid_col: str | None, ask_col: str | None) -> float | None:
    bid = parse_float(_cell(row, bid_col))
    ask = parse_float(_cell(row, ask_col))
    # A one-sided underlying quote (0 bid or 0 ask) is no mid.
    if bid is None or ask is None or not (bid > 0.0 and ask > 0.0):
        return None
    return 0.5 * (bid + ask)


def build_sheet(  # noqa: PLR0912, PLR0915 - the engine converter, ported line for line
    rows: Sequence[Mapping[str, Any]],
    header: Sequence[str],
    *,
    snapshot: str = "eod",
    spot: float | None = None,
    spot_from: str | None = None,
    root: str | None = None,
    quote_date: str | None = None,
    underlying_id: str | None = None,
    sheet_id: str | None = None,
    min_days_to_expiry: int | None = None,
    source_name: str = "",
) -> BuiltSheet:
    """Build an ``OptionQuoteSheet`` from vendor rows (the engine converter's mapping)."""

    cols = resolve_columns(header)
    for needed in ("expiration", "strike", "option_type"):
        if needed not in cols:
            msg = (
                f"column for {needed!r} not found; accepted names: "
                f"{list(COLUMN_CANDIDATES[needed])} (have: {list(header)})"
            )
            raise SheetBuildError(msg)
    if snapshot not in SNAPSHOTS:
        msg = "snapshot must be 'eod' or '1545'"
        raise SheetBuildError(msg)
    bid_col, ask_col = cols.get(f"bid_{snapshot}"), cols.get(f"ask_{snapshot}")
    if bid_col is None or ask_col is None:
        msg = (
            f"bid/ask columns for snapshot {snapshot!r} not found (accepted: "
            f"{list(COLUMN_CANDIDATES['bid_' + snapshot])} / "
            f"{list(COLUMN_CANDIDATES['ask_' + snapshot])})"
        )
        raise SheetBuildError(msg)

    rows, roots = _narrow_root(rows, cols, root)
    rows, as_of, dates = _narrow_date(rows, cols, quote_date)
    underlying_id = _underlying_id(rows, cols, underlying_id, root, roots)
    spot, spot_label = _spot(rows, cols, snapshot, spot)
    if spot_from is not None and spot_label == SPOT_GIVEN:
        spot_label = spot_from

    lines: dict[tuple[str, float], dict[str, Any]] = {}
    skipped = 0
    skipped_at: list[dict[str, Any]] = []
    too_close: set[str] = set()
    as_of_date = date.fromisoformat(as_of)

    def skip(row: Mapping[str, Any], reason: str) -> None:
        nonlocal skipped
        skipped += 1
        line_no = row.get(LINE_KEY)
        if isinstance(line_no, int) and len(skipped_at) < MAX_REPORTED_LINES:
            skipped_at.append({"line": line_no, "reason": reason})

    for row in rows:
        try:
            expiry = parse_date(row[cols["expiration"]])
            strike = parse_float(row[cols["strike"]])
            kind = str(row[cols["option_type"]]).strip().lower()
        except (ValueError, KeyError, AttributeError, TypeError) as exc:
            skip(row, f"unreadable expiration / strike / option type: {exc}")
            continue
        if strike is None:
            skip(row, "empty strike")
            continue
        if strike <= 0:
            skip(row, f"strike {strike} is not positive")
            continue
        if date.fromisoformat(expiry) < as_of_date:
            skip(row, f"expiry {expiry} is before the sheet date {as_of_date.isoformat()}")
            continue
        if kind in _CALL_VALUES:
            side = "call"
        elif kind in _PUT_VALUES:
            side = "put"
        else:
            skip(row, f"option type {kind!r} is neither call nor put")
            continue
        if (
            min_days_to_expiry is not None
            and (date.fromisoformat(expiry) - as_of_date).days < min_days_to_expiry
        ):
            too_close.add(expiry)
            continue
        try:
            values = {
                "bid": parse_float(row.get(bid_col)),
                "ask": parse_float(row.get(ask_col)),
                "volume": parse_float(row.get(cols["trade_volume"]))
                if "trade_volume" in cols
                else None,
                "open_interest": parse_float(row.get(cols["open_interest"]))
                if "open_interest" in cols
                else None,
            }
        except ValueError as exc:
            skip(row, f"unreadable bid / ask / volume / open interest: {exc}")
            continue
        negative = [k for k, v in values.items() if v is not None and v < _NEGATIVE_TOLERANCE]
        if negative:
            skip(row, f"negative {', '.join(negative)}")
            continue
        line = lines.setdefault((expiry, strike), {"expiry": expiry, "strike": strike})
        _set(line, f"{side}_bid", values["bid"])
        _set(line, f"{side}_ask", values["ask"])
        _set(line, f"{side}_volume", values["volume"])
        _set(line, f"{side}_open_interest", values["open_interest"])
    quotes = [lines[k] for k in sorted(lines)]
    if not quotes:
        msg = "no option rows could be read"
        if too_close:
            msg += f" (every expiry is closer than min_days_to_expiry={min_days_to_expiry})"
        raise SheetBuildError(msg, details=skipped_at)

    sheet_id = sheet_id or f"{underlying_id}_{as_of}_{snapshot}"
    return BuiltSheet(
        as_of_date=as_of,
        spot={
            "id": f"{underlying_id}_SPOT",
            "kind": "Price",
            "value": spot,
            "quote_type": "Curve",
        },
        sheet={
            "id": sheet_id,
            "underlying_id": underlying_id,
            "option_style": "European",
            "quotes": quotes,
        },
        source={
            "file": source_name,
            "snapshot": snapshot,
            "rows_read": len(rows),
            "rows_skipped": skipped,
            "rows_skipped_at": skipped_at,
            "lines": len(quotes),
            "expiries": sorted({q["expiry"] for q in quotes}),
            "expiries_dropped_min_days": sorted(too_close),
            "min_days_to_expiry": min_days_to_expiry,
            "quote_dates_present": dates,
            "roots_present": roots,
            "root_used": root if root is not None else (roots[0] if roots else None),
            "spot_from": spot_label,
            "columns": {k: cols[k] for k in sorted(cols)},
            "bid_column": bid_col,
            "ask_column": ask_col,
            "note": (
                "option_style European is assumed (index options); single-stock sheets "
                "(American) are rejected by the engine's forward fit"
            ),
        },
    )


def _set(line: dict[str, Any], key: str, value: float | None) -> None:
    if value is not None:
        line[key] = value


def _narrow_root(
    rows: Sequence[Mapping[str, Any]], cols: Mapping[str, str], root: str | None
) -> tuple[Sequence[Mapping[str, Any]], list[str]]:
    root_col = cols.get("root")
    roots = sorted({str(r[root_col]).strip() for r in rows if r.get(root_col)}) if root_col else []
    if root is not None:
        if root_col is None:
            msg = "root given but the rows have no root column"
            raise SheetBuildError(msg)
        rows = [r for r in rows if str(r.get(root_col) or "").strip() == root]
        if not rows:
            msg = f"no rows with root {root!r} (roots present: {roots})"
            raise SheetBuildError(msg)
    elif len(roots) > 1:
        msg = (
            f"several roots: {roots}; pick one with root (monthlies and weeklies "
            "settle differently and must not be mixed in one sheet)"
        )
        raise SheetBuildError(msg)
    return rows, roots


def _narrow_date(
    rows: Sequence[Mapping[str, Any]], cols: Mapping[str, str], quote_date: str | None
) -> tuple[Sequence[Mapping[str, Any]], str, list[str]]:
    date_col = cols.get("quote_date")
    try:
        dates = (
            sorted({parse_date(r[date_col]) for r in rows if r.get(date_col)}) if date_col else []
        )
    except ValueError as exc:
        raise SheetBuildError(f"quote_date column: {exc}") from exc
    if quote_date is not None:
        if date_col is not None:
            rows = [r for r in rows if r.get(date_col) and parse_date(r[date_col]) == quote_date]
            if not rows:
                msg = f"no rows dated {quote_date} (dates present: {dates})"
                raise SheetBuildError(msg)
        return rows, quote_date, dates
    if len(dates) == 1:
        return rows, dates[0], dates
    if len(dates) > 1:
        msg = f"several quote dates: {dates}; pick one with quote_date"
        raise SheetBuildError(msg)
    msg = "no quote_date column; give quote_date (YYYY-MM-DD)"
    raise SheetBuildError(msg)


def _underlying_id(
    rows: Sequence[Mapping[str, Any]],
    cols: Mapping[str, str],
    underlying_id: str | None,
    root: str | None,
    roots: Sequence[str],
) -> str:
    if underlying_id is not None:
        return underlying_id
    sym_col = cols.get("underlying_symbol")
    symbols = sorted({str(r[sym_col]).strip() for r in rows if r.get(sym_col)}) if sym_col else []
    if len(symbols) == 1:
        return symbols[0]
    if root is not None:
        return root
    if len(roots) == 1:
        return roots[0]
    msg = "cannot infer the underlying id; give underlying_id"
    raise SheetBuildError(msg)


def _spot(
    rows: Sequence[Mapping[str, Any]],
    cols: Mapping[str, str],
    snapshot: str,
    spot: float | None,
) -> tuple[float, str]:
    if spot is not None:
        if not spot > 0.0:
            msg = "spot must be > 0"
            raise SheetBuildError(msg)
        return spot, SPOT_GIVEN
    first = rows[0]

    def active(r: Mapping[str, Any]) -> float | None:
        return parse_float(_cell(r, cols.get("active_underlying_price_1545")))

    def mid_of(prefix: str) -> Callable[[Mapping[str, Any]], float | None]:
        return lambda r: _mid(
            r, cols.get(f"underlying_bid_{prefix}"), cols.get(f"underlying_ask_{prefix}")
        )

    candidates: list[tuple[str, Callable[[Mapping[str, Any]], float | None]]]
    if snapshot == "1545":
        candidates = [
            ("file_active_underlying_price_1545", active),
            ("file_bid_ask_mid_1545", mid_of("1545")),
            (SPOT_FILE_MID, mid_of("eod")),
        ]
    else:
        candidates = [
            (SPOT_FILE_MID, mid_of("eod")),
            ("file_active_underlying_price_1545", active),
        ]
    for label, read in candidates:
        try:
            value = read(first)
        except (TypeError, ValueError, AttributeError):
            value = None
        if value is not None and value > 0.0:
            return value, label
    msg = "no usable underlying price column for the spot; give spot"
    raise SpotUnavailableError(msg)


def build_sheet_from_csv(text: str, **kwargs: Any) -> BuiltSheet:  # noqa: ANN401
    """Parse a pasted / uploaded CSV in the engine converter's input format."""

    reader = csv.DictReader(io.StringIO(text.lstrip("﻿")))
    rows: list[dict[str, Any]] = []
    try:
        header = list(reader.fieldnames or [])
        if not header:
            msg = "the CSV has no header row"
            raise SheetBuildError(msg)
        for row in reader:
            row_with_line: dict[str, Any] = dict(row)
            # Line of the record's first physical line (quoted newlines are rare).
            row_with_line[LINE_KEY] = reader.line_num
            rows.append(row_with_line)
    except csv.Error as exc:
        msg = f"the CSV cannot be read near line {reader.line_num}: {exc}"
        raise SheetBuildError(msg) from exc
    if not rows:
        msg = "the CSV has no data rows"
        raise SheetBuildError(msg)
    return build_sheet(rows, header, **kwargs)


__all__ = [
    "COLUMN_CANDIDATES",
    "LINE_KEY",
    "SNAPSHOTS",
    "SPOT_FILE_MID",
    "SPOT_GIVEN",
    "BuiltSheet",
    "SheetBuildError",
    "SpotUnavailableError",
    "build_sheet",
    "build_sheet_from_csv",
    "parse_date",
    "resolve_columns",
    "validate_quote_lines",
]
