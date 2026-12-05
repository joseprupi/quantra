"""The market-data date the seeded examples, the rolled curves and the portal's As-Of share.

The bundle keeps some curves current: the seeded examples and the curves
built on public feeds are rolled to "today's" date by ``roll-curve-dates``,
the end-of-day snapshot is taken at that date and the portal defaults its
As-Of to it. All of them must use ONE date, and that date must be one on
which every rolled curve can price:

* each public curve family the install loads (the US Treasury par yields;
  the Bank of England SONIA OIS curve when ``QUANTRA_BOE_DATA=1``) publishes
  on its own calendar. A date one family has and another does not (a UK
  business day that is a US holiday, Thanksgiving 2026-11-26) cannot price a
  curve of the other family (its helpers' calendar has no such business day).
  The date is the latest date on which EVERY loaded family has a complete set
  of values ("complete": every series of the family that published in the
  month before its last date);
* series that are not curve families (FX fixings, synthetic index fixings,
  inflation prints) never set the date: they may be dated today.

:func:`market_data_date` returns that date, or ``None`` when no family has
data (a fresh install whose feeds did not load): then nothing is rolled and
the examples keep their seeded date.

Pure SQL over ``md.quote_points`` through the caller's connection (``md_ro`` /
``md_rw``); no state.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from typing import Any, Final

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

from quantra_common.public_data import boe_data_enabled


@dataclass(frozen=True, slots=True)
class CurveFamily:
    """A public feed whose curves are rolled (canonical-id prefix)."""

    label: str
    prefix: str
    boe: bool = False


#: The curve families, in the order the portal names them.
CURVE_FAMILIES: Final[tuple[CurveFamily, ...]] = (
    CurveFamily("Bank of England SONIA OIS", "GBP.RATES.BOE.OIS.", boe=True),
    CurveFamily("US Treasury par yields", "USD.RATES.UST.OFFICIAL."),
)

# Complete dates of one family over the month before its last date.
_COMPLETE_DATES_SQL: Final[str] = """
    WITH fam AS (
      SELECT canonical_id, (as_of AT TIME ZONE 'UTC')::date AS d
      FROM md.quote_points
      WHERE canonical_id LIKE :prefix
    ), recent AS (
      SELECT * FROM fam WHERE d >= (SELECT max(d) FROM fam) - 31
    ), per_day AS (
      SELECT d, count(DISTINCT canonical_id) AS n FROM recent GROUP BY d
    )
    SELECT d FROM per_day
    WHERE n = (SELECT count(DISTINCT canonical_id) FROM recent)
    ORDER BY d DESC
"""


@dataclass(frozen=True, slots=True)
class MarketDataDate:
    """The shared date and, per loaded family, its own latest complete date."""

    as_of: date | None
    families: Mapping[str, date]

    def as_dict(self) -> dict[str, Any]:
        return {
            "as_of": self.as_of.isoformat() if self.as_of else None,
            "families": {k: v.isoformat() for k, v in self.families.items()},
        }


def families_in_use(environ: Mapping[str, str] | None = None) -> tuple[CurveFamily, ...]:
    """The families this install loads (BoE only with ``QUANTRA_BOE_DATA=1``)."""

    enabled = boe_data_enabled(environ)
    return tuple(f for f in CURVE_FAMILIES if enabled or not f.boe)


def common_date(per_family: Mapping[str, Sequence[date]]) -> date | None:
    """The latest date complete in every family that has data (``None``: none has)."""

    sets = [set(days) for days in per_family.values() if days]
    if not sets:
        return None
    shared = set.intersection(*sets)
    if shared:
        return max(shared)
    # No common day in the window (one family stopped publishing a month
    # ago): the oldest family's last day, so no family prices past its data.
    return min(max(s) for s in sets)


async def market_data_date(
    conn: AsyncConnection,
    families: Sequence[CurveFamily] | None = None,
) -> MarketDataDate:
    """The date examples, rolled curves, the EOD snapshot and the default As-Of use."""

    per_family: dict[str, list[date]] = {}
    for family in families if families is not None else families_in_use():
        result = await conn.execute(text(_COMPLETE_DATES_SQL), {"prefix": f"{family.prefix}%"})
        per_family[family.prefix] = [r["d"] for r in result.mappings().all()]
    return MarketDataDate(
        as_of=common_date(per_family),
        families={k: v[0] for k, v in per_family.items() if v},
    )


__all__ = [
    "CURVE_FAMILIES",
    "CurveFamily",
    "MarketDataDate",
    "common_date",
    "families_in_use",
    "market_data_date",
]
