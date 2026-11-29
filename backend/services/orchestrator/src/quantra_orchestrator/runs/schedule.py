"""Trade schedules read off a saved trade, without the engine.

The runner uses them to decide which trades to send through a pass, never to
price: an approximation here can only make a pass price more trades than
needed (the callers keep margins and fall back to "include it" whenever a
trade's dates cannot be read).

* :func:`schedule_dates`: the unadjusted dates of a regular schedule generated
  backward from the termination date (QuantLib ``DateGeneration::Backward``,
  no end-of-month rule), the effective date first (front stub).
* :func:`may_pay_between`: could a trade settle a cash flow in ``(after,
  until]``? Every schedule date (and the maturity) within the window widened
  by ``margin_days`` on both sides, which covers business-day adjustment and
  short payment lags.
"""

from __future__ import annotations

from calendar import monthrange
from collections.abc import Mapping
from datetime import date, timedelta
from typing import Any, Final

FREQUENCY_MONTHS: Final[dict[str, int]] = {
    "Annual": 12,
    "Semiannual": 6,
    "EveryFourthMonth": 4,
    "Quarterly": 3,
    "Bimonthly": 2,
    "Monthly": 1,
}
MARGIN_DAYS: Final[int] = 7
_MAX_PERIODS: Final[int] = 2000


def parse_date(value: object) -> date | None:
    if isinstance(value, date):
        return value
    if isinstance(value, str) and len(value) >= 10:  # noqa: PLR2004 -- ISO date
        try:
            return date.fromisoformat(value[:10])
        except ValueError:
            return None
    return None


def months_of(frequency: object) -> int | None:
    """Months per period of a frequency name (``None``: unknown or ``Once``)."""

    return FREQUENCY_MONTHS.get(str(frequency)) if frequency is not None else None


def add_months(day: date, months: int) -> date:
    total = day.month - 1 + months
    year, month = day.year + total // 12, total % 12 + 1
    return date(year, month, min(day.day, monthrange(year, month)[1]))


def schedule_dates(effective: date, termination: date, months: int) -> list[date]:
    """Unadjusted backward schedule: ``[effective, ..., termination]``."""

    dates = [termination]
    k = 1
    while k < _MAX_PERIODS:
        d = add_months(termination, -months * k)
        if d <= effective:
            break
        dates.append(d)
        k += 1
    dates.append(effective)
    return sorted(set(dates))


def _leg_frequencies(kind: str, body: Mapping[str, Any]) -> list[object]:
    if kind in ("swaps_ir", "swaptions"):
        out: list[object] = []
        for leg in ("fixed_leg", "floating_leg"):
            schedule = (body.get(leg) or {}).get("schedule") or {}
            out.append(schedule.get("frequency"))
        return out
    return [body.get("frequency")]


def may_pay_between(  # noqa: PLR0911 -- "include it" exits
    kind: str,
    body: Mapping[str, Any] | None,
    after: date,
    until: date,
    *,
    margin_days: int = MARGIN_DAYS,
) -> bool:
    """Could the trade settle something in ``(after, until]``? ``True`` when unsure."""

    if not body:
        return True
    low = after - timedelta(days=margin_days)
    high = until + timedelta(days=margin_days)
    if kind == "fx_forwards":
        maturity = parse_date(body.get("maturity_date"))
        return maturity is None or low < maturity <= high
    if kind not in ("swaps_ir", "bonds_fixed", "bonds_floating"):
        return True
    effective = parse_date(body.get("effective_date") or body.get("issue_date"))
    termination = parse_date(body.get("termination_date") or body.get("maturity_date"))
    if effective is None or termination is None:
        return True
    if termination <= low or effective > high:
        return False
    for frequency in _leg_frequencies(kind, body):
        months = months_of(frequency)
        if months is None:
            if frequency is None or str(frequency) != "Once":
                return True
            continue
        if any(low < d <= high for d in schedule_dates(effective, termination, months)):
            return True
    return low < termination <= high


__all__ = [
    "FREQUENCY_MONTHS",
    "MARGIN_DAYS",
    "add_months",
    "may_pay_between",
    "months_of",
    "parse_date",
    "schedule_dates",
]
