"""Equity-vol input edge cases that used to answer 500."""

from __future__ import annotations

from datetime import date

from quantra_orchestrator.api.equity_vol import _flat_dividend_curve


def test_flat_dividend_curve_on_a_leap_day() -> None:
    curve = _flat_dividend_curve("X_DIV", date(2028, 2, 29))
    dates = [p["point"]["date"] for p in curve["points"] if "date" in p.get("point", {})]
    assert dates
    assert max(dates) == "2058-02-28"
