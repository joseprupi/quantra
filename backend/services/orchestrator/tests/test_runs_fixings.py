"""Runner fixing pre-flight: the needed fixing date of a floating trade (no engine)."""

from __future__ import annotations

import random
from datetime import date, timedelta

import pytest

from quantra_orchestrator.runs.fixings import (
    IndexFacts,
    missing_after_last,
    preflight_error,
    required_fixing,
)

AS_OF = date(2026, 11, 20)  # a Friday


def _weekdays(as_of: date) -> tuple[date, date, frozenset[date]]:
    first, last = as_of - timedelta(days=420), as_of + timedelta(days=15)
    days = {
        first + timedelta(days=i)
        for i in range((last - first).days + 1)
        if (first + timedelta(days=i)).weekday() < 5
    }
    return first, last, frozenset(days)


def _index(*, overnight: bool, last: date | None) -> IndexFacts:
    dates = frozenset({last}) if last else frozenset()
    return IndexFacts(
        name="ESTR" if overnight else "EURIBOR_6M",
        overnight=overnight,
        calendar=0,
        fixing_days=0 if overnight else 2,
        last_fixing=last,
        fixing_dates=dates,
    )


def _swap(effective: str, termination: str, *, frequency: str = "Semiannual") -> dict[str, object]:
    return {
        "effective_date": effective,
        "termination_date": termination,
        "floating_leg": {"schedule": {"frequency": frequency}, "fixing_days": 2},
    }


def test_ibor_needs_the_fixing_of_the_current_period() -> None:
    cal = _weekdays(AS_OF)
    euribor = _index(overnight=False, last=date(2026, 11, 18))
    # Current period started Wed 2026-11-18: fixed two business days before, Mon 11-16.
    needed = required_fixing("swaps_ir", _swap("2024-11-18", "2029-11-18"), euribor, AS_OF, cal)
    assert needed == date(2026, 11, 16)
    assert not missing_after_last(euribor, needed)  # published before the last fixing
    # The next period starts Mon 2026-11-23 and fixed Thu 11-19, before as_of:
    # that fixing is needed already (the current period fixed on 05-21).
    later = _swap("2024-11-23", "2029-11-23")
    assert required_fixing("swaps_ir", later, euribor, AS_OF, cal) == date(2026, 11, 19)
    assert missing_after_last(euribor, date(2026, 11, 19))
    # A swap starting Mon 11-23 (first coupon fixed Thu 11-19) too.
    fresh = _swap("2026-11-23", "2031-11-23")
    assert required_fixing("swaps_ir", fresh, euribor, AS_OF, cal) == date(2026, 11, 19)
    # The next period starting in a month fixes later: only the current one.
    month = _swap("2024-12-21", "2029-12-21")
    assert required_fixing("swaps_ir", month, euribor, AS_OF, cal) == date(2026, 6, 18)
    # A period starting today fixed 2 days ago (Wed 11-18): published.
    today = _swap("2025-11-20", "2030-11-20")
    assert required_fixing("swaps_ir", today, euribor, AS_OF, cal) == date(2026, 11, 18)
    # A swap not started yet needs nothing.
    assert (
        required_fixing("swaps_ir", _swap("2026-12-01", "2031-12-01"), euribor, AS_OF, cal) is None
    )


def test_overnight_needs_the_previous_business_day() -> None:
    cal = _weekdays(AS_OF)
    estr = _index(overnight=True, last=date(2026, 11, 18))
    swap = _swap("2025-03-10", "2030-03-10", frequency="Annual")
    needed = required_fixing("swaps_ir", swap, estr, AS_OF, cal)
    assert needed == date(2026, 11, 19)
    assert missing_after_last(estr, needed)
    error = preflight_error("swaps_ir", estr, needed)
    assert error["code"] == "missing_required_fixing"
    assert error["details"][0] == {
        "index": "ESTR",
        "fixing_date": "2026-11-19",
        "last_fixing": "2026-11-18",
        "product_kind": "swaps_ir",
        "preflight": True,
    }
    # Monday: the previous business day is Friday.
    monday = date(2026, 11, 23)
    assert required_fixing("swaps_ir", swap, estr, monday, _weekdays(monday)) == date(2026, 11, 20)
    # Published: nothing to refuse.
    published = _index(overnight=True, last=date(2026, 11, 19))
    assert not missing_after_last(published, needed)


def test_unsure_cases_are_left_to_the_engine() -> None:
    cal = _weekdays(AS_OF)
    estr = _index(overnight=True, last=date(2026, 11, 18))
    swap = _swap("2025-03-10", "2030-03-10", frequency="Annual")
    for leg in ({"lookback_days": 2}, {"in_arrears": True}, {"apply_observation_shift": True}):
        body = {**swap, "floating_leg": {"schedule": {"frequency": "Annual"}, **leg}}
        assert required_fixing("swaps_ir", body, estr, AS_OF, cal) is None
    euribor = _index(overnight=False, last=None)
    assert required_fixing("swaps_ir", {}, euribor, AS_OF, cal) is None
    unknown_frequency = _swap("2024-11-18", "2029-11-18", frequency="Lunar")
    assert required_fixing("swaps_ir", unknown_frequency, euribor, AS_OF, cal) is None
    assert required_fixing("cds", swap, euribor, AS_OF, cal) is None
    # An index without any fixing: every needed date is missing.
    assert missing_after_last(euribor, date(2026, 11, 16))
    assert not missing_after_last(euribor, None)


def test_frn_reads_its_own_schedule_fields() -> None:
    cal = _weekdays(AS_OF)
    euribor = _index(overnight=False, last=date(2026, 11, 13))
    frn = {
        "issue_date": "2025-11-18",
        "effective_date": "2025-11-18",
        "termination_date": "2030-11-18",
        "frequency": "Semiannual",
        "fixing_days": 2,
        "convention": "ModifiedFollowing",
    }
    needed = required_fixing("bonds_floating", frn, euribor, AS_OF, cal)
    assert needed == date(2026, 11, 16)
    assert missing_after_last(euribor, needed)


def test_only_the_dates_around_the_run_date_are_adjusted_same_answers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """0.11.1 adjusts a few schedule dates around as_of, not all: same needed dates."""

    from quantra_orchestrator.runs import fixings  # noqa: PLC0415

    rng = random.Random(20261121)  # noqa: S311 -- test data
    cases = []
    for _ in range(3000):
        start = AS_OF - timedelta(days=rng.randint(-40, 30 * 365))
        end = start + timedelta(days=rng.randint(30, 30 * 365))
        freq = rng.choice(["Annual", "Semiannual", "Quarterly", "Monthly"])
        overnight = rng.random() < 0.5
        cases.append((_swap(start.isoformat(), end.isoformat(), frequency=freq), overnight))
    as_ofs = [AS_OF, date(2026, 11, 23), date(2026, 11, 16)]
    fast = [
        required_fixing("swaps_ir", s, _index(overnight=o, last=None), d, _weekdays(d))
        for s, o in cases
        for d in as_ofs
    ]
    monkeypatch.setattr(fixings, "_dates_near", lambda dates, _as_of: dates)
    full = [
        required_fixing("swaps_ir", s, _index(overnight=o, last=None), d, _weekdays(d))
        for s, o in cases
        for d in as_ofs
    ]
    assert fast == full
    assert sum(1 for x in full if x is not None) > 1000
