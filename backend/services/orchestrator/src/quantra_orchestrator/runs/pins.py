"""The market a run reads: its snapshot, as is, or altered for a P&L pass.

A valuation run reads its frozen snapshot at the snapshot's own date. A
``pnl_roll`` run (queued by a P&L report, :mod:`quantra_orchestrator.pnl`)
reads the OLDER run's snapshot at the NEWER run's date:

* **roll** (always, when the run's ``as_of`` is after the snapshot's): every
  market object at the version the snapshot pins, every quote at the value it
  froze, and those values are also answered at the new date (a quote frozen at
  the snapshot's ``as_of`` is read at the run's ``as_of``). The objects keep
  their own dates (a curve keeps its reference date), so the pass measures
  what time alone does to the trades on an unchanged market.
* **factor** (``runs.pin``): one market object read at another version (the
  newer snapshot's) and the quotes it references read at the newer snapshot's
  values; everything else as in the roll.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import date
from typing import Any

from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_orchestrator.portfolio.context import MarketPin
from quantra_orchestrator.portfolio.pinning import load_market_pin


def roll_quotes(
    quotes: Mapping[tuple[str, date], tuple[float, str | None]], frozen_at: date, as_of: date
) -> dict[tuple[str, date], tuple[float, str | None]]:
    """The quotes of a pin also answered at ``as_of`` (values frozen at ``frozen_at``)."""

    out = dict(quotes)
    if as_of == frozen_at:
        return out
    for (cid, day), value in quotes.items():
        if day == frozen_at:
            out.setdefault((cid, as_of), value)
    return out


async def derive_pin(
    ro: AsyncEngine,
    owner: str,
    base: MarketPin,
    as_of: date,
    spec: dict[str, Any] | None,
) -> MarketPin:
    """The pin a run reads: ``base`` rolled to ``as_of`` and altered by ``spec``.

    ``spec`` (``runs.pin``): ``{"overrides": [{kind, id, version}],
    "quotes_from": {"snapshot_id", "canonical_ids": [...]},
    "fixings_from": "<snapshot id>"}``. ``fixings_from`` reads the index
    fixings frozen from market-data series in that (newer) snapshot instead of
    the base's: a fixing published between the two dates is history, as the
    indices of the roll are read at the newer version. Without a spec and at
    the snapshot's own date the base pin is returned unchanged.
    """

    if as_of == base.as_of and not spec:
        return base
    quotes = roll_quotes(base.quotes, base.as_of, as_of)
    overrides: dict[str, dict[str, int]] = {}
    for item in (spec or {}).get("overrides") or []:
        overrides.setdefault(str(item["kind"]), {})[str(item["id"])] = int(item["version"])
    source = (spec or {}).get("quotes_from") or {}
    wanted = {str(c) for c in source.get("canonical_ids") or []}
    if source.get("snapshot_id") and wanted:
        other = await load_market_pin(
            ro_engine=ro, owner_uid=owner, snapshot_id=str(source["snapshot_id"])
        )
        for (cid, day), value in other.quotes.items():
            if cid not in wanted:
                continue
            quotes[(cid, as_of if day == other.as_of else day)] = value
            if day == other.as_of and other.as_of != as_of:
                quotes[(cid, day)] = value
    fixings, reader = base.fixings, base.fixings_reader
    fixings_from = (spec or {}).get("fixings_from")
    if fixings_from and str(fixings_from) != base.snapshot_id:
        newer = await load_market_pin(ro_engine=ro, owner_uid=owner, snapshot_id=str(fixings_from))
        fixings, reader = newer.fixings, newer.fixings_reader
    return MarketPin(
        snapshot_id=base.snapshot_id,
        name=base.name,
        as_of=as_of,
        item_count=base.item_count,
        quotes=quotes,
        overrides=overrides,
        fixings=fixings,
        fixings_reader=reader,
    )


def is_derived(pin: MarketPin, snapshot_as_of: date) -> bool:
    """True when the pin is not its snapshot as is (rolled or with overrides)."""

    return pin.as_of != snapshot_as_of or bool(pin.overrides)


__all__ = ["derive_pin", "is_derived", "roll_quotes"]
