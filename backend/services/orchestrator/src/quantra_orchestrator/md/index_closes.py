"""Index closes as the option-sheet spot fallback.

The licensed option EOD file carries the underlying bid / ask for some
underlyings only (``^SPX``); for ``^NDX``, ``^RUT`` and ``^DJX`` the columns are
0. The sheet builder then takes the spot from the daily index close stored as
market data (md_ingester source ``index_closes``: public index-history files
and FRED's public graph CSV), read through the MD service at
the quote date. Only a close dated exactly the quote date is used: a stale close
is never a spot. An unusable answer is dropped from the orchestrator's quote
cache so a retry right after the backfill sees the new close (the cache would
otherwise hold the miss for ``MD_CACHE_TTL_S``).

Resolution order (the caller's): explicit ``spot`` > the file's underlying bid /
ask mid > the index close here > typed 422 naming the series and the backfill
command.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import date, datetime
from typing import Final

from quantra_common.md_client import MdClient
from quantra_common.md_client.cache import quote_cache_key
from quantra_common.md_client.errors import MdClientError
from quantra_orchestrator.md.cache import TtlBoundedQuoteCache
from quantra_orchestrator.md.errors import map_md_client_error

# Option-file underlying symbol -> canonical index-close series.
DEFAULT_SPOT_INDEX_SERIES: Final[Mapping[str, str]] = {
    "^SPX": "USD.EQ.INDEX.SPX.1D.LEVEL",
    "^NDX": "USD.EQ.INDEX.NDX.1D.LEVEL",
    "^RUT": "USD.EQ.INDEX.RTY.1D.LEVEL",
    "^DJX": "USD.EQ.INDEX.DJX.1D.LEVEL",
}

# The md_ingester source that loads these series (the neutral alias of the
# public index-close source; all four ride it).
BACKFILL_SOURCE: Final[str] = "index_closes"


def spot_index_series(override_json: str | None) -> dict[str, str]:
    """The built-in map with the ``OPTION_SPOT_INDEX_SERIES`` JSON merged over it."""

    out = dict(DEFAULT_SPOT_INDEX_SERIES)
    if not override_json:
        return out
    raw = json.loads(override_json)
    if not isinstance(raw, dict):
        msg = "OPTION_SPOT_INDEX_SERIES must be a JSON object {symbol: canonical_id}"
        raise ValueError(msg)
    for symbol, series in raw.items():
        if series in (None, ""):
            out.pop(str(symbol), None)
        else:
            out[str(symbol)] = str(series)
    return out


def backfill_command(quote_date: date) -> str:
    day = quote_date.isoformat()
    return (
        f"quantra-md-ingester backfill --source {BACKFILL_SOURCE} --start-date {day} --as-of {day}"
    )


@dataclass(frozen=True, slots=True)
class IndexCloseSpot:
    value: float
    series: str
    as_of: date

    @property
    def label(self) -> str:
        return f"index_close:{self.series}@{self.as_of.isoformat()}"


class IndexCloseUnavailableError(ValueError):
    """No usable close; ``message`` + ``details`` say what to load."""

    def __init__(self, message: str, details: dict[str, object]) -> None:
        super().__init__(message)
        self.details = details


async def resolve_index_close(
    md_client: MdClient | None,
    *,
    underlying: str,
    quote_date: date,
    series_map: Mapping[str, str],
    cache: TtlBoundedQuoteCache | None = None,
) -> IndexCloseSpot:
    """The close of ``underlying``'s index series dated exactly ``quote_date``."""

    day = quote_date.isoformat()
    head = f"The licensed option file has no underlying price for {underlying} on {day}"
    series = series_map.get(underlying)
    if series is None:
        raise IndexCloseUnavailableError(
            f"{head} and no index-close series is configured for {underlying} "
            "(OPTION_SPOT_INDEX_SERIES). Give spot.",
            {"underlying": underlying, "quote_date": day, "series": None},
        )
    details: dict[str, object] = {
        "underlying": underlying,
        "quote_date": day,
        "series": series,
        "backfill_command": backfill_command(quote_date),
    }
    hint = (
        f"Give spot or load closes: {backfill_command(quote_date)} (md_ingester, loads {series})."
    )
    if md_client is None:
        raise IndexCloseUnavailableError(
            f"{head} and the market-data service is not configured on this deployment "
            f"(MD_SERVICE_URL), so the index close {series} cannot be read. Give spot.",
            details,
        )
    try:
        (resolved,) = await md_client.resolve_quotes([series], quote_date)
    except MdClientError as exc:
        raise map_md_client_error(exc, canonical_id=series, as_of=day) from exc
    stored_on = resolved.resolved_as_of.date() if resolved.resolved_as_of is not None else None
    if resolved.found and resolved.value is not None and stored_on == quote_date:
        value = float(resolved.value)
        if value > 0.0:
            return IndexCloseSpot(value=value, series=series, as_of=quote_date)
    if cache is not None:
        # Same key MdClient uses for a date as_of (naive midnight, no snapshot).
        midnight = datetime(quote_date.year, quote_date.month, quote_date.day)
        await cache.discard(quote_cache_key(series, midnight, None))
    latest = ""
    if resolved.found and resolved.value is not None and stored_on is not None:
        latest = f" (latest stored close is {resolved.value} on {stored_on.isoformat()})"
        details["latest_stored"] = stored_on.isoformat()
    raise IndexCloseUnavailableError(
        f"{head} and no index close is stored for {day} in {series}{latest}. {hint}",
        details,
    )


__all__ = [
    "BACKFILL_SOURCE",
    "DEFAULT_SPOT_INDEX_SERIES",
    "IndexCloseSpot",
    "IndexCloseUnavailableError",
    "backfill_command",
    "resolve_index_close",
    "spot_index_series",
]
