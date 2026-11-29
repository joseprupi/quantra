"""Index fixings read from a market-data series (``body.fixings_source``).

An index (``app.indices`` row or inline index) may name the series its past
fixings are published in, beside (or instead of) the manual ``fixings`` list::

    "body": {
      "fixings_source": {"kind": "series",
                         "quote_id": "USD.RATES.FRED.SOFR.1D.RATE",
                         "unit": "percent" | "decimal",   # optional
                         "lag_days": 0},                    # optional
      "fixings": [{"date": "2026-11-19", "value": 0.0391}]  # optional overrides
    }

At pricing, :func:`resolve_index_fixings` reads the series values dated
``as_of - FIXINGS_LOOKBACK_DAYS`` .. ``as_of`` through the request's
market-data client (the live client, or a market snapshot's frozen values:
:class:`~quantra_orchestrator.portfolio.pinning.SnapshotQuoteClient`),
converts them to decimal rates, and merges them with the manual fixings (a
manual value wins on its date). The result is written into the index body
(``fixings``) with a small provenance record (``fixings_resolved``), so the
one translator (:func:`~quantra_orchestrator.pricing._translator.translate_index`)
emits ``IndexDef.fixings`` the same way on every path. The translator refuses
an index that names a series but was not resolved, so no path can price on
the manual fixings alone by mistake.

Units: an explicit ``unit`` wins; otherwise each value's stored unit is used
(``decimal_rate`` as is, ``percent`` divided by 100). A series stored in any
other unit (an index level, a price) needs an explicit ``unit``.

``lag_days`` counts publication days: with ``lag_days: 1`` the value dated D
is the fixing of the previous dated value (a publisher that dates a rate by
the day it publishes it). Values dated on a Saturday or Sunday are left out
(no index calendar fixes on a weekend; the engine refuses such a fixing).
"""

from __future__ import annotations

import dataclasses
from collections.abc import Mapping, Sequence
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any, Final, Protocol

from fastapi import HTTPException, status

from quantra_common.md_client import MdClientError
from quantra_common.types import SeriesPoint
from quantra_orchestrator.md import map_md_client_error

FIXINGS_SOURCE_KEY: Final[str] = "fixings_source"
FIXINGS_RESOLVED_KEY: Final[str] = "fixings_resolved"
FIXINGS_SOURCE_INVALID_CODE: Final[str] = "fixings_source_invalid"
FIXINGS_SERIES_NOT_FOUND_CODE: Final[str] = "fixings_series_not_found"
DEFAULT_LOOKBACK_DAYS: Final[int] = 730

_UNITS: Final[tuple[str, ...]] = ("percent", "decimal")
_DECIMAL_STORAGE: Final[frozenset[str]] = frozenset({"decimal_rate", "decimal", "rate"})
_PERCENT_STORAGE: Final[frozenset[str]] = frozenset({"percent", "pct", "percentage"})
_SATURDAY: Final[int] = 5
_MAX_LAG: Final[int] = 30
_KNOWN_KEYS: Final[frozenset[str]] = frozenset({"kind", "quote_id", "unit", "lag_days"})


class FixingsSourceInvalidError(HTTPException):
    """422: ``fixings_source`` is malformed, or its series cannot be read as rates."""

    code: Final[str] = FIXINGS_SOURCE_INVALID_CODE

    def __init__(self, reason: str, *, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=reason)
        self.details: list[dict[str, Any]] = details or []


class FixingsSeriesNotFoundError(HTTPException):
    """422: ``fixings_source.quote_id`` names no series of the market-data catalog."""

    code: Final[str] = FIXINGS_SERIES_NOT_FOUND_CODE

    def __init__(self, quote_id: str, *, field: str) -> None:
        super().__init__(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=(
                f"Series {quote_id!r} is not in the market-data catalog. Create it "
                "(POST /v1/market-data/series) or pick an existing series."
            ),
        )
        self.details: list[dict[str, Any]] = [{"field": field, "quote_id": quote_id}]


@dataclass(frozen=True, slots=True)
class FixingsSource:
    """A parsed ``fixings_source``."""

    quote_id: str
    unit: str | None = None
    lag_days: int = 0

    def as_body(self) -> dict[str, Any]:
        out: dict[str, Any] = {"kind": "series", "quote_id": self.quote_id}
        if self.unit is not None:
            out["unit"] = self.unit
        if self.lag_days:
            out["lag_days"] = self.lag_days
        return out


def _bad(field: str, value: object, reason: str) -> FixingsSourceInvalidError:
    return FixingsSourceInvalidError(
        f"{field}: {reason}", details=[{"field": field, "value": value, "reason": reason}]
    )


def parse_fixings_source(raw: object, *, field: str = "body.fixings_source") -> FixingsSource:
    """Read one ``fixings_source`` strictly (422 ``fixings_source_invalid``)."""

    if not isinstance(raw, Mapping):
        raise _bad(field, raw, 'expected {"kind": "series", "quote_id": ...}')
    unknown = sorted(set(raw) - _KNOWN_KEYS)
    if unknown:
        raise _bad(field, unknown, f"unknown key(s) {', '.join(unknown)}")
    kind = raw.get("kind", "series")
    if kind != "series":
        raise _bad(f"{field}.kind", kind, 'the only kind is "series"')
    quote_id = raw.get("quote_id")
    if not isinstance(quote_id, str) or not quote_id.strip():
        raise _bad(f"{field}.quote_id", quote_id, "a market-data canonical id is required")
    unit = raw.get("unit")
    if unit is not None and unit not in _UNITS:
        raise _bad(f"{field}.unit", unit, 'expected "percent" or "decimal"')
    lag = raw.get("lag_days", 0)
    if lag is None:
        lag = 0
    if isinstance(lag, bool) or not isinstance(lag, int) or not 0 <= lag <= _MAX_LAG:
        raise _bad(f"{field}.lag_days", lag, f"expected an integer from 0 to {_MAX_LAG}")
    return FixingsSource(quote_id=quote_id.strip(), unit=unit, lag_days=lag)


def _layers(body: Mapping[str, Any]) -> tuple[Mapping[str, Any], Mapping[str, Any] | None]:
    nested = body.get("body")
    return body, nested if isinstance(nested, Mapping) else None


def _merged_view(body: Mapping[str, Any]) -> dict[str, Any]:
    """The body as the translator reads it (a nested portal ``body`` wins)."""

    outer, nested = _layers(body)
    if nested is None:
        return dict(outer)
    return {**{k: v for k, v in outer.items() if k != "body"}, **nested}


def fixings_source_of(body: Mapping[str, Any] | None) -> FixingsSource | None:
    """The parsed ``fixings_source`` of an index body (``None`` when it has none)."""

    if not body:
        return None
    raw = _merged_view(body).get(FIXINGS_SOURCE_KEY)
    if raw is None:
        return None
    return parse_fixings_source(raw)


def is_unresolved(body: Mapping[str, Any] | None) -> bool:
    """True when the body names a series but its fixings were not resolved yet."""

    if not body:
        return False
    view = _merged_view(body)
    return view.get(FIXINGS_SOURCE_KEY) is not None and FIXINGS_RESOLVED_KEY not in view


# ---------------------------------------------------------------------------
# Conversion
# ---------------------------------------------------------------------------


def to_fixings(
    points: Sequence[SeriesPoint], source: FixingsSource
) -> tuple[list[tuple[date, float]], int]:
    """``([(fixing date, decimal rate)], weekend values left out)`` of a series window."""

    ordered = sorted(points, key=lambda p: p.as_of)
    values: list[tuple[date, float]] = []
    for point in ordered:
        values.append((point.as_of, _decimal(point, source)))
    if source.lag_days:
        lag = source.lag_days
        values = [(values[i][0], values[i + lag][1]) for i in range(len(values) - lag)]
    kept = [(d, v) for d, v in values if d.weekday() < _SATURDAY]
    return kept, len(values) - len(kept)


def _decimal(point: SeriesPoint, source: FixingsSource) -> float:
    if source.unit == "percent":
        return point.value / 100.0
    if source.unit == "decimal":
        return point.value
    units = (point.units or "").strip().lower()
    if not units or units in _DECIMAL_STORAGE:
        return point.value
    if units in _PERCENT_STORAGE:
        return point.value / 100.0
    raise FixingsSourceInvalidError(
        (
            f"Series {source.quote_id!r} stores its values in {point.units!r}, not as rates. "
            'Set fixings_source.unit ("percent" or "decimal") to read it as index fixings.'
        ),
        details=[
            {
                "field": "body.fixings_source.unit",
                "quote_id": source.quote_id,
                "series_units": point.units,
            }
        ],
    )


# ---------------------------------------------------------------------------
# Resolution
# ---------------------------------------------------------------------------


class SeriesReader(Protocol):
    """What the resolver needs off a market-data client (live or snapshot)."""

    async def series_points(
        self, canonical_id: str, start: date, end: date
    ) -> list[SeriesPoint]: ...


class _Named(Protocol):
    @property
    def name(self) -> str: ...

    @property
    def body(self) -> Mapping[str, Any]: ...


class _HasBody(_Named, Protocol):
    def model_copy(self, *, update: Mapping[str, Any] | None = None, deep: bool = False) -> Any: ...  # noqa: ANN401


# Provenance of the indices resolved in the current request / runner task, by
# every name the engine may use for the index; read when the engine reports a
# missing fixing so the error names the series and its last value.
_PROVENANCE: ContextVar[dict[str, dict[str, Any]] | None] = ContextVar(
    "quantra_fixings_provenance", default=None
)
_PROVENANCE_CAP: Final[int] = 256


def lookback_days() -> int:
    """``FIXINGS_LOOKBACK_DAYS`` (orchestrator settings), else the default."""

    try:
        from quantra_orchestrator.settings import (  # noqa: PLC0415 -- avoid import cycles
            get_orchestrator_settings,
        )

        return int(get_orchestrator_settings().fixings_lookback_days)
    except Exception:  # settings unavailable (scripts, unit tests)
        return DEFAULT_LOOKBACK_DAYS


def window_start(as_of: date, days: int | None = None) -> date:
    return as_of - timedelta(days=days if days is not None else lookback_days())


def _record(aliases: set[str], provenance: dict[str, Any]) -> None:
    table = _PROVENANCE.get()
    if table is None or len(table) > _PROVENANCE_CAP:
        table = {}
        _PROVENANCE.set(table)
    for alias in aliases:
        if alias:
            table[alias.lower()] = provenance


def provenance_for(index_name: str | None) -> dict[str, Any] | None:
    """The fixings provenance of the index the engine names, if it read a series."""

    table = _PROVENANCE.get()
    if not table:
        return None
    if index_name:
        key = index_name.lower()
        if key in table:
            return table[key]
        best = max((k for k in table if key.startswith(k)), key=len, default=None)
        if best is not None:
            return table[best]
    distinct = {id(v): v for v in table.values()}
    return next(iter(distinct.values())) if len(distinct) == 1 else None


def reset_provenance() -> None:
    _PROVENANCE.set(None)


def _manual_dates(view: Mapping[str, Any]) -> set[str]:
    raw = view.get("fixings")
    if not isinstance(raw, list):
        return set()
    return {
        str(entry["date"])
        for entry in raw
        if isinstance(entry, Mapping) and isinstance(entry.get("date"), str)
    }


async def resolve_index_fixings[IndexT: _HasBody](
    index: IndexT,
    *,
    as_of: date,
    md_client: SeriesReader,
    days: int | None = None,
) -> IndexT:
    """``index`` with its series fixings merged into ``body.fixings`` (see the module doc).

    An index without ``fixings_source``, or one already resolved, is returned
    unchanged. A market-data failure is the usual ``md_unreachable`` /
    ``md_upstream_error``.
    """

    body = index.body or {}
    source = fixings_source_of(body)
    if source is None:
        return index
    view = _merged_view(body)
    if FIXINGS_RESOLVED_KEY in view:
        return index
    start = window_start(as_of, days)
    try:
        points = await md_client.series_points(source.quote_id, start, as_of)
    except MdClientError as exc:
        raise map_md_client_error(
            exc, canonical_id=source.quote_id, as_of=as_of.isoformat()
        ) from exc
    series, weekend = to_fixings(points, source)
    manual = _manual_dates(view)
    raw_manual = view.get("fixings")
    merged: list[Any] = list(raw_manual) if isinstance(raw_manual, list) else []
    merged.extend(
        {"date": d.isoformat(), "value": v} for d, v in series if d.isoformat() not in manual
    )
    merged.sort(key=lambda e: str(e.get("date")) if isinstance(e, Mapping) else "")
    used = [d for d, _ in series if d.isoformat() not in manual]
    sources = sorted({p.source_label or p.source or "" for p in points} - {""})
    provenance: dict[str, Any] = {
        "quote_id": source.quote_id,
        "points": len(series),
        "first": series[0][0].isoformat() if series else None,
        "last": series[-1][0].isoformat() if series else None,
        "window_start": start.isoformat(),
        "as_of": as_of.isoformat(),
        "unit": source.unit or (points[-1].units if points else None),
        "lag_days": source.lag_days,
        "manual_overrides": len(series) - len(used),
        "manual_only": len(manual - {d.isoformat() for d, _ in series}),
        "weekend_values_skipped": weekend,
        "sources": sources,
    }
    outer, nested = _layers(body)
    target = dict(nested if nested is not None else outer)
    target["fixings"] = merged
    target[FIXINGS_RESOLVED_KEY] = provenance
    new_body = {**outer, "body": target} if nested is not None else target
    _record(_aliases(index, view), provenance)
    return index.model_copy(update={"body": new_body})  # type: ignore[no-any-return]


def _aliases(index: _Named, view: Mapping[str, Any]) -> set[str]:
    out = {str(index.name)}
    for key in ("source_name", "name", "family_name", "index_name", "id", "local_id"):
        value = view.get(key)
        if isinstance(value, str) and value:
            out.add(value)
    return out


async def resolve_indices_fixings[IndexT: _HasBody](
    indices: Sequence[IndexT],
    *,
    as_of: date,
    md_client: SeriesReader,
) -> list[IndexT]:
    """:func:`resolve_index_fixings` over a list (order kept)."""

    return [
        await resolve_index_fixings(index, as_of=as_of, md_client=md_client) for index in indices
    ]


async def with_resolved_fixings[AssembledT](
    assembled: AssembledT, *, as_of: date, md_client: SeriesReader
) -> AssembledT:
    """An assembler output (frozen dataclass) with its ``index`` / ``indices`` resolved.

    The one call every pricing path makes between assembling the market and
    translating it; returns ``assembled`` itself when nothing reads a series.
    """

    updates: dict[str, Any] = {}
    index = getattr(assembled, "index", None)
    if index is not None:
        resolved = await resolve_index_fixings(index, as_of=as_of, md_client=md_client)
        if resolved is not index:
            updates["index"] = resolved
    indices = getattr(assembled, "indices", None)
    if indices:
        resolved_list = await resolve_indices_fixings(
            list(indices), as_of=as_of, md_client=md_client
        )
        if any(a is not b for a, b in zip(resolved_list, indices, strict=True)):
            updates["indices"] = (
                tuple(resolved_list) if isinstance(indices, tuple) else resolved_list
            )
    if not updates:
        return assembled
    return dataclasses.replace(assembled, **updates)  # type: ignore[type-var]


def record_fixings(request_payload: dict[str, Any], *indices: _Named | None) -> None:
    """Add ``fixings_resolved`` (one entry per index that read a series) to a history request."""

    records = provenance_list(*indices)
    if records:
        request_payload["fixings_resolved"] = records


def provenance_of(index: _Named | None) -> dict[str, Any] | None:
    """The ``fixings_resolved`` record of a resolved index (``None`` when it reads no series)."""

    if index is None or not index.body:
        return None
    value = _merged_view(index.body).get(FIXINGS_RESOLVED_KEY)
    return dict(value) if isinstance(value, Mapping) else None


def provenance_list(*indices: _Named | None) -> list[dict[str, Any]]:
    """``fixings_resolved`` of every given index that read a series, named."""

    out: list[dict[str, Any]] = []
    for index in indices:
        record = provenance_of(index)
        if record is not None:
            out.append({"index": index.name if index is not None else None, **record})
    return out


__all__ = [
    "DEFAULT_LOOKBACK_DAYS",
    "FIXINGS_RESOLVED_KEY",
    "FIXINGS_SERIES_NOT_FOUND_CODE",
    "FIXINGS_SOURCE_INVALID_CODE",
    "FIXINGS_SOURCE_KEY",
    "FixingsSeriesNotFoundError",
    "FixingsSource",
    "FixingsSourceInvalidError",
    "SeriesReader",
    "fixings_source_of",
    "is_unresolved",
    "lookback_days",
    "parse_fixings_source",
    "provenance_for",
    "provenance_list",
    "provenance_of",
    "record_fixings",
    "reset_provenance",
    "resolve_index_fixings",
    "resolve_indices_fixings",
    "to_fixings",
    "window_start",
    "with_resolved_fixings",
]
