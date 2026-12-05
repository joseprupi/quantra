"""The one market-data date examples, rolled curves and the default As-Of share."""

from __future__ import annotations

from datetime import date

from quantra_common.market_dates import common_date, families_in_use


def test_us_holiday_is_skipped_when_both_families_load() -> None:
    # 2026-11-26: UK business day, US Thanksgiving (no Treasury yields).
    boe = [date(2026, 11, 26), date(2026, 11, 25), date(2026, 11, 24)]
    ust = [date(2026, 11, 25), date(2026, 11, 24)]
    assert common_date({"boe": boe, "ust": ust}) == date(2026, 11, 25)


def test_one_family_alone_gives_its_own_date() -> None:
    assert common_date({"ust": [date(2026, 12, 3)], "boe": []}) == date(2026, 12, 3)


def test_no_family_with_data_gives_none() -> None:
    assert common_date({"ust": [], "boe": []}) is None
    assert common_date({}) is None


def test_no_common_day_falls_back_to_the_older_family() -> None:
    assert common_date({"a": [date(2026, 12, 3)], "b": [date(2026, 10, 1)]}) == date(2026, 10, 1)


def test_boe_family_only_with_the_switch() -> None:
    assert [f.prefix for f in families_in_use({})] == ["USD.RATES.UST.OFFICIAL."]
    assert [f.prefix for f in families_in_use({"QUANTRA_BOE_DATA": "1"})] == [
        "GBP.RATES.BOE.OIS.",
        "USD.RATES.UST.OFFICIAL.",
    ]
