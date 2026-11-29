"""The market snapshot the current pricing request reads (request-scoped).

Set once per pricing request by the shared ``market_pin`` dependency
(:mod:`quantra_orchestrator.portfolio.pinning`); read by the pricing-history
write, the response models and the trace. Kept free of heavy imports so the
models can use it.
"""

from __future__ import annotations

from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import date
from typing import Any
from uuid import UUID

from pydantic import Field


@dataclass(slots=True)
class MarketPin:
    """A loaded, frozen market snapshot for the duration of one pricing request."""

    snapshot_id: str
    name: str
    as_of: date
    item_count: int
    # (canonical_id, date) -> (value, source)
    quotes: dict[tuple[str, date], tuple[float, str | None]] = field(default_factory=dict)
    # item kind -> {entity id -> version}: objects read at another version than
    # the snapshot pins (a P&L factor pass; empty for an ordinary pin).
    overrides: dict[str, dict[str, int]] = field(default_factory=dict)
    # canonical_id -> [(fixing date, value, units, source)], oldest first: the
    # series values frozen as index fixings (``market_snapshot_fixings``) that
    # are known already (given, or read so far by ``fixings_reader``).
    fixings: dict[str, list[tuple[date, float, str | None, str | None]]] = field(
        default_factory=dict
    )
    # Reads one series of frozen fixings on first use and keeps it (a
    # ``portfolio.pinning.SnapshotFixingsReader``): a price that reads no index
    # series reads none, and a run reads each series once for all its trades.
    fixings_reader: Any = None

    def summary(self) -> dict[str, Any]:
        return {
            "market_snapshot_id": self.snapshot_id,
            "name": self.name,
            "as_of": self.as_of.isoformat(),
            "item_count": self.item_count,
            "quote_count": len(self.quotes),
        }


PIN: ContextVar[MarketPin | None] = ContextVar("quantra_market_pin", default=None)


def current_market_pin() -> MarketPin | None:
    """The market snapshot the current pricing request reads, if any."""

    return PIN.get()


def current_market_snapshot_id() -> str | None:
    """Id of the market snapshot the current pricing request reads (``None``: live)."""

    pin = PIN.get()
    return pin.snapshot_id if pin is not None else None


def _current_uuid() -> UUID | None:
    value = current_market_snapshot_id()
    return UUID(value) if value is not None else None


def market_snapshot_request_field() -> Any:  # noqa: ANN401 -- a pydantic FieldInfo
    """``market_snapshot_id`` on every ``/v1/price/*`` request model."""

    return Field(
        default=None,
        description=(
            "Price against a frozen market snapshot (``/v1/market-snapshots``): the "
            "curves, curve sets, surfaces, credit curves, indices, models, FX spots and "
            "commodity curves the request references are read at the versions the "
            "snapshot pins, and every quote from the snapshot's frozen values, never "
            "from the live catalog. ``as_of`` must be the snapshot's date. A referenced "
            "object the snapshot does not hold is refused (422 snapshot_missing_item). "
            "Cannot be combined with ``snapshot_id``."
        ),
    )


def market_snapshot_response_field() -> Any:  # noqa: ANN401 -- a pydantic FieldInfo
    """``market_snapshot_id`` on every ``/v1/price/*`` response model."""

    return Field(
        default_factory=_current_uuid,
        description=(
            "The market snapshot this price read (null: priced on the live catalog). "
            "Also recorded on the pricing-history row."
        ),
    )


__all__ = [
    "PIN",
    "MarketPin",
    "current_market_pin",
    "current_market_snapshot_id",
    "market_snapshot_request_field",
    "market_snapshot_response_field",
]
