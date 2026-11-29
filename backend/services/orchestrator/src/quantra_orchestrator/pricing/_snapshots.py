"""One parser for the quote pins of an ``app.snapshots`` row (every pricing route).

A snapshot's ``content`` pins quote values so a price is reproducible. The
accepted shapes (all routes read them the same way):

* ``{"<canonical id>": 0.0425}`` — bare values;
* ``{"<canonical id>": {"value": 0.0425, "source": "..."}}``;
* ``{"quotes": [{"canonical_id": "...", "value": ..., "source": ...}, ...]}``;
* ``{"quotes": {"<canonical id>": 0.0425 | {"value": ...}}}``.

The keys ``quotes`` and ``md_version_etag`` are reserved. Booleans are not
values. An entry that matches none of these shapes is skipped (its id falls
through to live market data).
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from datetime import date, datetime
from typing import Any, Final

from fastapi import HTTPException, status

_RESERVED_KEYS: Final[frozenset[str]] = frozenset({"quotes", "md_version_etag"})


def _number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value)


def _pin(raw: object) -> dict[str, Any] | None:
    value = _number(raw)
    if value is not None:
        return {"value": value, "source": None}
    if isinstance(raw, Mapping):
        value = _number(raw.get("value"))
        if value is not None:
            return {"value": value, "source": raw.get("source")}
    return None


def pins_from_content(content: Mapping[str, Any]) -> dict[str, dict[str, Any]]:
    """``canonical_id → {value, source}`` for every pin the content carries."""

    pins: dict[str, dict[str, Any]] = {}
    quotes = content.get("quotes")
    if isinstance(quotes, list):
        for entry in quotes:
            if isinstance(entry, Mapping) and isinstance(entry.get("canonical_id"), str):
                pin = _pin(entry)
                if pin is not None:
                    pins[str(entry["canonical_id"])] = pin
    elif isinstance(quotes, Mapping):
        for cid, raw in quotes.items():
            pin = _pin(raw)
            if isinstance(cid, str) and pin is not None:
                pins[cid] = pin
    for key, raw in content.items():
        if not isinstance(key, str) or key in _RESERVED_KEYS:
            continue
        pin = _pin(raw)
        if pin is not None:
            pins[key] = pin
    return pins


PRICING_AS_OF_MISMATCH_CODE: Final[str] = "pricing_as_of_mismatch"
_STALE_IDS_SHOWN: Final[int] = 5


class SnapshotAsOfMismatchError(HTTPException):
    """422: a snapshot pins quotes for another date than the request's ``as_of``.

    A snapshot freezes the quotes of one day. Pricing at another date with it
    would mix that day's quotes with the request's dates, so the request is
    refused with the code every route uses for dated market objects.
    """

    code: Final[str] = PRICING_AS_OF_MISMATCH_CODE

    def __init__(
        self,
        *,
        snapshot_id: str,
        name: str,
        snapshot_as_of: date,
        as_of: date,
        product: str,
    ) -> None:
        super().__init__(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=(
                f"Snapshot {name!r} pins quotes as of {snapshot_as_of.isoformat()}; the "
                f"request has as_of = {as_of.isoformat()}. Price at the snapshot's date "
                "or leave snapshot_id out to use live market data."
            ),
        )
        self.details: list[dict[str, Any]] | None = [
            {
                "entity": "snapshot",
                "id": snapshot_id,
                "name": name,
                "reference_date": snapshot_as_of.isoformat(),
                "as_of": as_of.isoformat(),
                "rule": "pricing_as_of_mismatch",
                "product": product,
            }
        ]


def check_snapshot_as_of(
    row: Any,  # noqa: ANN401 -- a dict or a SQLAlchemy RowMapping
    *,
    as_of: date | None,
    product: str,
) -> None:
    """Refuse a snapshot row whose ``as_of`` differs from the pricing ``as_of``.

    ``row`` is the ``app.snapshots`` row (``id``, ``name``, ``as_of``). A row
    without ``as_of`` (older callers that do not select it) or a request
    without ``as_of`` is not checked.
    """

    snapshot_as_of = row.get("as_of")
    if isinstance(snapshot_as_of, datetime):
        snapshot_as_of = snapshot_as_of.date()
    if as_of is None or not isinstance(snapshot_as_of, date):
        return
    if snapshot_as_of != as_of:
        raise SnapshotAsOfMismatchError(
            snapshot_id=str(row.get("id")),
            name=str(row.get("name")),
            snapshot_as_of=snapshot_as_of,
            as_of=as_of,
            product=product,
        )


def annotate_stale_quotes(
    exc: HTTPException, results: Iterable[Any], missing: Iterable[str]
) -> HTTPException:
    """Say which missing quotes have a value that is only too old.

    The market-data client resolves a value dated more than
    ``MD_MAX_QUOTE_AGE_DAYS`` before the requested date as missing and
    reports its date in ``stale_resolved_as_of``. For those ids the error
    message names the latest date and each ``details`` entry gains
    ``latest_as_of`` and ``reason: "stale"``; the code is unchanged.
    """

    missing_set = set(missing)
    stale: dict[str, str] = {}
    for result in results:
        cid = getattr(result, "canonical_id", None)
        when = getattr(result, "stale_resolved_as_of", None)
        if cid in missing_set and when is not None:
            stale[str(cid)] = when.date().isoformat() if isinstance(when, datetime) else str(when)
    if not stale:
        return exc
    shown = ", ".join(
        f"{cid} (latest value {day})" for cid, day in list(stale.items())[:_STALE_IDS_SHOWN]
    )
    more = "" if len(stale) <= _STALE_IDS_SHOWN else f" and {len(stale) - _STALE_IDS_SHOWN} more"
    exc.detail = (
        f"{exc.detail} Stale: {shown}{more}; values older than the allowed quote age "
        "(MD_MAX_QUOTE_AGE_DAYS) are not used. Ingest newer data or price at an earlier as_of."
    )
    details = getattr(exc, "details", None)
    if isinstance(details, list):
        for entry in details:
            if isinstance(entry, dict) and entry.get("canonical_id") in stale:
                entry["latest_as_of"] = stale[entry["canonical_id"]]
                entry["reason"] = "stale"
    return exc


__all__ = [
    "SnapshotAsOfMismatchError",
    "annotate_stale_quotes",
    "check_snapshot_as_of",
    "pins_from_content",
]
