"""Pure date-roll rules for the seeded demo examples."""

from __future__ import annotations

from datetime import date

from quantra_common.demo_examples import (
    MARKER_COLUMNS,
    SEED_MARKER_KEY,
    add_months,
    marker,
    read_marker,
    roll_entity_json,
    roll_json,
)

_OLD = date(2025, 1, 15)
_NEW = date(2026, 11, 16)


def test_add_months_clamps_day() -> None:
    assert add_months(date(2025, 1, 31), 1) == date(2025, 2, 28)
    assert add_months(date(2024, 2, 29), 12) == date(2025, 2, 28)
    assert add_months(date(2025, 11, 30), -12) == date(2024, 11, 30)


def test_marker_round_trip() -> None:
    container = {SEED_MARKER_KEY: marker(_OLD)}
    assert read_marker(container) == _OLD
    assert read_marker({}) is None
    assert read_marker({SEED_MARKER_KEY: {"anchor": "nope"}}) is None
    assert read_marker(None) is None


def test_every_date_shifts_by_the_anchor_distance() -> None:
    rolled = roll_json({"reference_date": "2025-01-15", "x": ["2025-03-01"]}, _OLD, _NEW)
    assert rolled["reference_date"] == "2026-11-16"
    assert rolled["x"] == ["2026-12-31"]  # +670 days, same as the anchor


def test_start_end_pair_keeps_its_month_tenor() -> None:
    trade = {"effective_date": "2025-01-22", "termination_date": "2030-01-22"}
    rolled = roll_json(trade, _OLD, _NEW)
    assert rolled["effective_date"] == "2026-11-23"
    assert rolled["termination_date"] == "2031-11-23"  # still exactly 5Y


def test_non_tenor_pair_shifts_uniformly() -> None:
    trade = {"effective_date": "2025-01-22", "termination_date": "2030-01-20"}
    rolled = roll_json(trade, _OLD, _NEW)
    assert rolled["termination_date"] == "2031-11-21"


def test_fixings_move_by_whole_months_and_stay_on_the_first() -> None:
    index = {"fixings": [{"date": "2024-10-01", "value": 108.4}]}
    rolled = roll_json(index, _OLD, _NEW)
    # Jan 2025 -> Nov 2026 = 22 months.
    assert rolled["fixings"] == [{"date": "2026-08-01", "value": 108.4}]


def test_market_data_dates_land_on_the_new_anchor() -> None:
    # A portal Save row adopted at its trade date (2025-01-15) carries an inline
    # curve copy dated later (2025-03-01): shifting it by the anchor distance would
    # put it months after the pricing date; it is pinned to the new anchor instead.
    row = {
        "request": {
            "pricing": {
                "as_of_date": "2025-01-15",
                "curves": [{"id": "discount", "reference_date": "2025-03-01"}],
            },
            "swaps": [{"effective_date": "2025-01-17"}],
        },
        "fixings": [{"date": "2024-12-01", "reference_date": "2024-12-01"}],
    }
    rolled = roll_json(row, _OLD, _NEW)
    assert rolled["request"]["pricing"]["as_of_date"] == "2026-11-16"
    assert rolled["request"]["pricing"]["curves"][0]["reference_date"] == "2026-11-16"
    assert rolled["request"]["swaps"][0]["effective_date"] == "2026-11-18"  # shifted
    # inside fixings the month rule wins
    assert rolled["fixings"][0]["reference_date"] == "2026-10-01"


def test_timestamps_and_non_dates_untouched() -> None:
    node = {"createdAt": "2025-01-15T10:00:00Z", "name": "2025-01-15 curve", "n": 5}
    assert roll_json(node, _OLD, _NEW) == node


def test_roll_entity_json_requires_marker_and_is_idempotent() -> None:
    assert roll_entity_json({"reference_date": "2025-01-15"}, _NEW) is None
    marked = {"d": "2025-01-15", SEED_MARKER_KEY: {**marker(_OLD), "note": "kept"}}
    rolled = roll_entity_json(marked, _NEW)
    assert rolled is not None
    assert rolled["d"] == "2026-11-16"
    assert rolled[SEED_MARKER_KEY] == {"set": "demo", "anchor": "2026-11-16", "note": "kept"}
    assert roll_entity_json(rolled, _NEW) is None  # already there


def test_marker_columns_cover_every_rolled_table() -> None:
    assert MARKER_COLUMNS["curves"] == "body"
    assert MARKER_COLUMNS["vol_surfaces"] == "payload"
    assert all(MARKER_COLUMNS[t] == "request" for t in ("swaps_ir", "cds", "equity_options"))
