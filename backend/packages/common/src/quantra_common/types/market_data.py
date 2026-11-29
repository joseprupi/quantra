"""Market-data shaped types shared across services."""

from __future__ import annotations

from datetime import date, datetime

from pydantic import BaseModel, Field


class ResolvedQuote(BaseModel):
    """Result of resolving a market-data reference (may be a miss)."""

    canonical_id: str
    requested_as_of: datetime | None = None
    found: bool
    is_exact: bool = False
    resolved_as_of: datetime | None = None
    value: float | None = None
    source: str | None = None
    vendor_id: str | None = None
    source_label: str | None = Field(
        default=None,
        description=(
            "Where the value comes from, for people (the MD service's label: a label "
            "given at import, else the feed's source tag, else None)."
        ),
    )
    stale_resolved_as_of: datetime | None = Field(
        default=None,
        description=(
            "Set when the market-data service had a value, but dated earlier than "
            "the client's staleness limit allows; ``found`` is then false. The "
            "date lets a caller say 'latest value is from D' instead of 'missing'."
        ),
    )


class SeriesPoint(BaseModel):
    """One dated value of a market-data series (``GET /series/{id}`` on the MD service)."""

    canonical_id: str
    as_of: date
    value: float
    units: str | None = Field(
        default=None,
        description="Storage unit of ``value`` (``decimal_rate``, ``percent``, ``level``...).",
    )
    source: str | None = None
    source_label: str | None = None
