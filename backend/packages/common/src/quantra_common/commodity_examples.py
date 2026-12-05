"""Commodity examples that follow the market-data date (used by the example books).

The engine's commodity examples (``commodities/examples.json``) carry explicit
dates everywhere (contract months, last trading dates, past fixings,
holidays, market-data series per month) and price at their own date,
2026-11-13, only: the platform's date rule for dated market objects. They
cannot be shifted to another date consistently, so they stay as they are
(reference examples, equal to the engine's own numbers) and are not in the
example books.

The books hold commodity swaps on a ROLLING market built here instead: one
synthetic futures contract whose months, last trading dates and prices are a
function of the date only, and swaps whose monthly periods start the month
after that date. ``roll-curve-dates`` rebuilds them at the shared market-data
date every day (:func:`rolled_curve`, :func:`rolled_legs`), so the books
value with no refusal on the default snapshot. Rows are identified by their
creation reason (:data:`ROLLING_REASON`) and registered by the roll job, like
the other examples; a copy a user saves is never rolled.

Contract rule (synthetic): month ``M`` stops trading on the last weekday on or
before the 20th of the month before ``M``; the contract lists the 36 months
from the first month still trading on the date; the price of the ``k``-th
listed month is ``base + slope * k`` (contango). Pure, no I/O.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import date, timedelta
from typing import Any, Final

from quantra_common.demo_examples import add_months

#: ``X-Change-Reason`` of the rows built here (and what the roll job registers).
ROLLING_REASON: Final[str] = "seeded commodity example (rolled daily)"
#: ``app.managed_entities.role`` of those rows.
ROLLING_ROLE: Final[str] = "commodity_example"

CONTRACT_ID: Final[str] = "SYN_ROLL"
CURVE_NAME: Final[str] = "Example · SYN_ROLL futures (rolling)"
LISTED_MONTHS: Final[int] = 36
#: The rolling example swaps: (name, months, fixed price, quantity per period,
#: receive fixed).
SWAP_RECIPES: Final[tuple[tuple[str, int, float, float, bool], ...]] = (
    ("Example · Fixed vs SYN_ROLL front month, 6 months (rolling)", 6, 70.5, 5000.0, True),
    ("Example · Fixed vs SYN_ROLL front month, 12 months (rolling)", 12, 71.5, 2000.0, False),
    ("Example · Fixed vs SYN_ROLL front month, 24 months (rolling)", 24, 72.5, 1000.0, True),
)
_LAST_TRADE_DAY: Final[int] = 20
_SATURDAY: Final[int] = 5


def last_trade_date(month: date) -> date:
    """Last trading date of delivery month ``month`` (any day of it)."""

    prev = add_months(month.replace(day=1), -1)
    day = prev.replace(day=_LAST_TRADE_DAY)
    while day.weekday() >= _SATURDAY:
        day -= timedelta(days=1)
    return day


def first_trading_month(as_of: date) -> date:
    """The first delivery month still trading on ``as_of`` (first of that month)."""

    month = add_months(as_of.replace(day=1), 1)
    while last_trade_date(month) < as_of:
        month = add_months(month, 1)
    return month


def contract_months(
    as_of: date, *, base: float = 70.0, slope: float = 0.25
) -> list[dict[str, Any]]:
    """The listed months on ``as_of`` with their last trading dates and prices."""

    first = first_trading_month(as_of)
    out: list[dict[str, Any]] = []
    for k in range(LISTED_MONTHS):
        month = add_months(first, k)
        out.append(
            {
                "month": month.strftime("%Y-%m"),
                "last_trade_date": last_trade_date(month).isoformat(),
                "price": round(base + slope * k, 4),
            }
        )
    return out


def rolled_curve(as_of: date) -> dict[str, Any]:
    """The rolling curve's create body at ``as_of`` (``POST /v1/commodity-curves``)."""

    return {
        "name": CURVE_NAME,
        "currency": "USD",
        "unit": "bbl",
        "as_of_date": as_of.isoformat(),
        "contract": {
            "id": CONTRACT_ID,
            "pricing_calendar": "WeekendsOnly",
            "pricing_holidays": [],
            "months": contract_months(as_of),
            "fixings": [],
        },
    }


def swap_window(as_of: date, months: int) -> tuple[date, date]:
    """Monthly periods of ``months`` months starting the month after ``as_of``."""

    start = add_months(as_of.replace(day=1), 1)
    end = add_months(start, months) - timedelta(days=1)
    return start, end


def _months_of(periods: Mapping[str, Any]) -> int:
    start = date.fromisoformat(str(periods["start_date"]))
    end = date.fromisoformat(str(periods["end_date"])) + timedelta(days=1)
    return max(1, (end.year - start.year) * 12 + (end.month - start.month))


def rolled_legs(
    leg1: Mapping[str, Any], leg2: Mapping[str, Any], as_of: date
) -> tuple[dict[str, Any], dict[str, Any], date, date]:
    """Both legs with their periods moved to start the month after ``as_of``.

    Keeps the number of months; returns ``(leg1, leg2, start, end)``.
    """

    months = _months_of(leg1["periods"])
    start, end = swap_window(as_of, months)
    out = []
    for leg in (leg1, leg2):
        periods = {
            **leg["periods"],
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
        }
        out.append({**leg, "periods": periods})
    return out[0], out[1], start, end


def swap_legs(
    *,
    as_of: date,
    months: int,
    fixed_price: float,
    quantity: float,
    curve_id: str,
    discount_curve_id: str,
    receive_fixed: bool = True,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """A fixed vs front-month swap on the rolling curve (``leg1`` fixed)."""

    start, end = swap_window(as_of, months)
    periods = {
        "start_date": start.isoformat(),
        "end_date": end.isoformat(),
        "frequency": "Monthly",
    }
    common = {
        "periods": periods,
        "quantity": {"value": quantity, "basis": "PerPeriod"},
        "payment_calendar": "UnitedStatesSettlement",
        "payment_lag": 5,
        "payment_convention": "Following",
        "discount_curve_id": discount_curve_id,
    }
    fixed = {
        "pay_receive": "Receive" if receive_fixed else "Pay",
        **common,
        "price_type": "CommodityFixedPrice",
        "price": {"price": fixed_price},
    }
    floating = {
        "pay_receive": "Pay" if receive_fixed else "Receive",
        **common,
        "price_type": "FuturesFloatingPrice",
        "price": {
            "nearby": 1,
            "roll_days_before_expiry": 0,
            "spread": 0.0,
            "commodity_curve_id": curve_id,
        },
    }
    return fixed, floating


__all__ = [
    "CONTRACT_ID",
    "CURVE_NAME",
    "LISTED_MONTHS",
    "ROLLING_REASON",
    "ROLLING_ROLE",
    "SWAP_RECIPES",
    "contract_months",
    "first_trading_month",
    "last_trade_date",
    "rolled_curve",
    "rolled_legs",
    "swap_legs",
    "swap_window",
]
