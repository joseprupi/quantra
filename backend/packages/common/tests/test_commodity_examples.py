"""The rolling commodity market of the example books (pure)."""

from __future__ import annotations

from datetime import date

from quantra_common.commodity_examples import (
    LISTED_MONTHS,
    contract_months,
    first_trading_month,
    last_trade_date,
    rolled_curve,
    rolled_legs,
    swap_legs,
)


def test_last_trade_date_is_a_weekday_on_or_before_the_20th_of_the_month_before() -> None:
    assert last_trade_date(date(2027, 1, 1)) == date(2026, 12, 18)  # 20th is a Sunday
    assert last_trade_date(date(2026, 12, 1)) == date(2026, 11, 20)


def test_first_trading_month_skips_expired_months() -> None:
    assert first_trading_month(date(2026, 11, 20)) == date(2026, 12, 1)
    assert first_trading_month(date(2026, 11, 23)) == date(2027, 1, 1)


def test_curve_lists_trading_months_only() -> None:
    months = contract_months(date(2026, 11, 25))
    assert len(months) == LISTED_MONTHS
    assert months[0]["month"] == "2027-01"
    assert all(m["last_trade_date"] >= "2026-11-25" for m in months)
    assert rolled_curve(date(2026, 11, 25))["as_of_date"] == "2026-11-25"


def test_swap_rolls_keep_their_months() -> None:
    leg1, leg2 = swap_legs(
        as_of=date(2025, 1, 15),
        months=12,
        fixed_price=70.0,
        quantity=10.0,
        curve_id="c",
        discount_curve_id="d",
    )
    assert leg1["periods"]["start_date"] == "2025-02-01"
    assert leg1["periods"]["end_date"] == "2026-01-31"
    new1, new2, start, end = rolled_legs(leg1, leg2, date(2026, 11, 25))
    assert (start, end) == (date(2026, 12, 1), date(2027, 11, 30))
    assert new1["periods"] == new2["periods"]
    assert new1["price"] == leg1["price"]
    assert rolled_legs(new1, new2, date(2026, 11, 25))[0] == new1  # idempotent
