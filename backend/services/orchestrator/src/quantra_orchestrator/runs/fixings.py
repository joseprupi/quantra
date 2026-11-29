"""Runner pre-flight: the historical fixing a floating trade needs at the run's date.

A floating coupon that started before ``as_of`` fixed in the past: the engine
needs that fixing in the index's ``fixings`` and refuses the WHOLE engine
request when one trade lacks it (the runner then splits the batch in halves
down to the trade). On a day whose fixing was not published yet that is
thousands of trades and tens of thousands of engine requests. Before
batching, the runner computes for each IR swap, swaption underlying and FRN
the fixing date its current coupon needs and refuses up front the trades
whose date is after the index's last published fixing; the split stays as the
safety net.

Conservative by construction (a wrongly refused trade is worse than a split):

* the current period is found on the trade's regular schedule (generated
  backward from the termination date, :func:`schedule_dates`) adjusted with
  the index calendar's business days, fetched from the engine once per
  calendar and run (no calendar arithmetic is guessed);
* IBOR: the fixing date is the period start moved back the index's fixing
  days (business days); needed when it is before ``as_of``;
* overnight: the business day before ``as_of``, when the period started
  before it; a leg with a lookback, lockout or observation shift, an
  in-arrears leg, or a date the business-day table does not cover is skipped;
* a trade is refused only when the needed date is AFTER the index's last
  fixing (a gap inside the history is left to the engine), and the executor
  first prices one flagged trade of each market alone: if that one prices,
  the pre-flight is overruled for the market.
"""

from __future__ import annotations

import bisect
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from itertools import pairwise
from typing import Any, Final

import flatbuffers

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client._generated.quantra.CalendarBusinessDaysRequest import (
    CalendarBusinessDaysRequestT,
)
from quantra_common.engine_client._generated.quantra.CalendarBusinessDaysResponse import (
    CalendarBusinessDaysResponse,
    CalendarBusinessDaysResponseT,
)
from quantra_common.engine_client._generated.quantra.IndexType import IndexType
from quantra_orchestrator.runs.schedule import months_of, parse_date, schedule_dates

FIXING_KINDS: Final[frozenset[str]] = frozenset({"swaps_ir", "swaptions", "bonds_floating"})
LOOKBACK_DAYS: Final[int] = 420
LOOKAHEAD_DAYS: Final[int] = 15


@dataclass(frozen=True, slots=True)
class IndexFacts:
    """What the pre-flight reads off a translated index."""

    name: str
    overnight: bool
    calendar: int
    fixing_days: int
    last_fixing: date | None
    fixing_dates: frozenset[date]


def index_facts(index_def: Any) -> IndexFacts:  # noqa: ANN401 -- an IndexDefT
    dates = frozenset(
        d for d in (parse_date(getattr(f, "date", None)) for f in index_def.fixings or []) if d
    )
    return IndexFacts(
        name=str(index_def.name.decode() if isinstance(index_def.name, bytes) else index_def.name),
        overnight=int(index_def.indexType) == IndexType.Overnight,
        calendar=int(index_def.calendar),
        fixing_days=int(index_def.fixingDays or 0),
        last_fixing=max(dates) if dates else None,
        fixing_dates=dates,
    )


async def business_days(
    engine: EngineClient, calendar: int, as_of: date
) -> tuple[date, date, frozenset[date]]:
    """``(first, last, business days)`` of ``calendar`` around ``as_of`` (one engine call)."""

    first = as_of - timedelta(days=LOOKBACK_DAYS)
    last = as_of + timedelta(days=LOOKAHEAD_DAYS)
    request = CalendarBusinessDaysRequestT()
    request.calendar = calendar
    request.startDate = first.isoformat()
    request.endDate = last.isoformat()
    request.includeStart = True
    request.includeEnd = True
    builder = flatbuffers.Builder(256)
    builder.ForceDefaults(True)
    builder.Finish(request.Pack(builder))
    raw = await engine.call(EngineRpc.CALENDAR_BUSINESS_DAYS, bytes(builder.Output()))
    decoded = CalendarBusinessDaysResponseT.InitFromObj(
        CalendarBusinessDaysResponse.GetRootAs(bytearray(raw), 0)
    )
    days = frozenset(
        d
        for d in (
            parse_date(x.decode() if isinstance(x, bytes) else x) for x in decoded.dates or []
        )
        if d is not None
    )
    return first, last, days


class _Calendar:
    def __init__(self, first: date, last: date, days: frozenset[date]) -> None:
        self.first, self.last, self.days = first, last, days

    def covers(self, d: date) -> bool:
        return self.first <= d <= self.last

    def adjust(self, d: date, convention: str) -> date | None:
        if convention == "Unadjusted":
            return d
        step = -1 if convention == "Preceding" else 1
        out = d
        while self.covers(out) and out not in self.days:
            out += timedelta(days=step)
        if not self.covers(out):
            return None
        if convention == "ModifiedFollowing" and out.month != d.month:
            return self.adjust(d, "Preceding")
        return out

    def shift_back(self, d: date, n: int) -> date | None:
        out = d
        for _ in range(n):
            out -= timedelta(days=1)
            while self.covers(out) and out not in self.days:
                out -= timedelta(days=1)
        return out if self.covers(out) else None


def _leg(kind: str, body: Mapping[str, Any]) -> dict[str, Any] | None:
    """Effective / termination / frequency / convention / flags of the floating leg."""

    if kind in ("swaps_ir", "swaptions"):
        leg = body.get("floating_leg") or {}
        schedule = leg.get("schedule") or {}
        return {
            "effective": parse_date(body.get("effective_date")),
            "termination": parse_date(body.get("termination_date")),
            "frequency": schedule.get("frequency"),
            "convention": schedule.get("convention") or "ModifiedFollowing",
            "fixing_days": leg.get("fixing_days"),
            "skip": bool(
                leg.get("in_arrears")
                or leg.get("lookback_days")
                or leg.get("lockout_days")
                or leg.get("apply_observation_shift")
            ),
        }
    if kind == "bonds_floating":
        return {
            "effective": parse_date(body.get("effective_date") or body.get("issue_date")),
            "termination": parse_date(body.get("termination_date") or body.get("maturity_date")),
            "frequency": body.get("frequency"),
            "convention": body.get("convention") or "ModifiedFollowing",
            "fixing_days": body.get("fixing_days"),
            "skip": bool(body.get("in_arrears")),
        }
    return None


def required_fixing(  # noqa: PLR0911 -- "none / unsure" exits
    kind: str,
    body: Mapping[str, Any] | None,
    index: IndexFacts,
    as_of: date,
    calendar: tuple[date, date, frozenset[date]],
) -> date | None:
    """The past fixing date the current coupon needs at ``as_of`` (``None``: none / unsure)."""

    leg = _leg(kind, body or {})
    if leg is None or leg["skip"]:
        return None
    effective, termination = leg["effective"], leg["termination"]
    if effective is None or termination is None or not as_of < termination:
        return None
    if index.overnight and not effective < as_of:
        return None
    months = months_of(leg["frequency"]) or (12 if index.overnight else None)
    if months is None:
        return None
    cal = _Calendar(*calendar)
    starts: list[date] = []
    for d in _dates_near(schedule_dates(effective, termination, months), as_of):
        adjusted = cal.adjust(d, str(leg["convention"])) if cal.covers(d) else None
        starts.append(adjusted if adjusted is not None else d)
    if index.overnight:
        current = next((a for a, b in pairwise(starts) if a <= as_of < b), None)
        if current is None or not cal.covers(current) or current >= as_of:
            return None
        previous = cal.shift_back(as_of, 1)
        return previous if previous is not None and previous >= current else None
    raw_days = leg["fixing_days"]
    days = int(raw_days) if isinstance(raw_days, int) and raw_days >= 0 else index.fixing_days
    # The current coupon, and a coming one whose fixing date has already passed
    # (a period starting in the next few days): the latest fixing needed.
    needed: date | None = None
    for start, end in pairwise(starts):
        if end <= as_of or not cal.covers(start):
            continue
        fixing = cal.shift_back(start, days)
        if fixing is None or fixing >= as_of:
            break
        needed = fixing if needed is None else max(needed, fixing)
    return needed


# Schedule dates around the run's date that can matter: the current period's
# start and end, the next ones (a period starting within its fixing days), and
# one more on each side for business-day adjustment (a few days at most).
_NEAR_BEFORE: Final[int] = 2
_NEAR_AFTER: Final[int] = 3


def _dates_near(dates: list[date], as_of: date) -> list[date]:
    """The consecutive schedule dates around ``as_of`` (only they are adjusted)."""

    j = bisect.bisect_right(dates, as_of)
    return dates[max(0, j - _NEAR_BEFORE) : j + _NEAR_AFTER]


def missing_after_last(index: IndexFacts, needed: date | None) -> bool:
    """Refuse: the needed fixing is after the index's last published one."""

    if needed is None or needed in index.fixing_dates:
        return False
    return index.last_fixing is None or needed > index.last_fixing


def preflight_error(kind: str, index: IndexFacts, needed: date) -> dict[str, Any]:
    last = index.last_fixing.isoformat() if index.last_fixing else None
    return {
        "code": "missing_required_fixing",
        "message": (
            f"Missing required historical fixing for index '{index.name}' on "
            f"{needed.isoformat()} (its last fixing is {last or 'none'}). Add it to the "
            'index\'s ``fixings`` list (``[{"date": "YYYY-MM-DD", "value": <decimal '
            "rate>}]``), on the saved index, so the trade can price. (Found before pricing.)"
        ),
        "details": [
            {
                "index": index.name,
                "fixing_date": needed.isoformat(),
                "last_fixing": last,
                "product_kind": kind,
                "preflight": True,
            }
        ],
    }


def calendars_needed(indices: Sequence[IndexFacts]) -> set[int]:
    return {i.calendar for i in indices}


__all__ = [
    "FIXING_KINDS",
    "IndexFacts",
    "business_days",
    "calendars_needed",
    "index_facts",
    "missing_after_last",
    "preflight_error",
    "required_fixing",
]
