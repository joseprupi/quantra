"""Seeded demo examples that follow the live market-data date.

The demo seed (``scripts/seed_demo_entities.py --examples``) plants example
entities that carry INLINE rates (curves, a curve set, a credit curve, vol
surfaces, a swaption model, an inflation index with its CPI fixings, and one
trade per product). Each one carries a marker::

    {"seed_example": {"set": "demo", "anchor": "YYYY-MM-DD"}}

inside the entity's free-form JSON column (``body`` for reference data,
``payload`` for vol surfaces / swaption models, ``request`` for products).
``anchor`` is the date every date in the entity is currently written against
(a curve's ``reference_date``; a trade's pricing date).

``roll-curve-dates`` moves every marked entity to the latest ingested business
day with :func:`roll_entity_json`: all ``YYYY-MM-DD`` strings in the entity
shift by the same number of calendar days, except

* a start/end pair whose end was exactly ``start + k months`` (a 5Y swap, a
  10Y bond) keeps that tenor: ``end = new start + k months``;
* dates under a ``fixings`` list (index history, CPI levels on the 1st of the
  month) shift by the calendar-month distance between the two anchors, so
  monthly CPI fixings stay on the 1st and keep covering the same lagged
  months relative to the trade start;
* a market-data date (``reference_date``, ``as_of_date``, ``as_of``) is set TO
  the new anchor instead of shifted: an entity's own date already equals its
  anchor, and a portal "Save" row adopted at its trade's date carries inline
  curve copies dated elsewhere (a curve built after the trade) that must land
  on the pricing date, never after it.

Entities WITHOUT the marker (anything a user created) are never touched.

This module is pure (no I/O) so the seed script, the ingester roll job and
the tests share one implementation.
"""

from __future__ import annotations

import calendar
import re
from collections.abc import Mapping
from datetime import date
from typing import Any, Final

SEED_MARKER_KEY: Final[str] = "seed_example"
DEMO_SET: Final[str] = "demo"

# Example books (``scripts/seed_demo_books.py``): the trades whose pricing
# fails once a date passes (a forward or a bond that has matured, a CPI
# fixing that the example index no longer holds once it rolled) carry the
# marker too and are created with this change reason; ``roll-curve-dates``
# registers them (role :data:`BOOK_ROLE`) and moves them with the examples,
# so the books value at any later date. The other book trades keep their
# dates (seasoned swaps read their fixings from market-data series).
BOOK_ROLLING_REASON: Final[str] = "seeded example book (rolled daily)"
BOOK_ROLE: Final[str] = "example_book"
BOOK_ROLLING_TABLES: Final[tuple[str, ...]] = ("fx_forwards", "swaps_inflation", "bonds_fixed")

# Table -> JSONB column holding the marker (and the entity's dates).
MARKER_COLUMNS: Final[dict[str, str]] = {
    "curves": "body",
    "curve_sets": "body",
    "credit_curves": "body",
    "indices": "body",
    "vol_surfaces": "payload",
    "swaption_models": "payload",
    "swaps_ir": "request",
    "swaps_inflation": "request",
    "swaptions": "request",
    "bonds_fixed": "request",
    "bonds_floating": "request",
    "cds": "request",
    "equity_options": "request",
    "fx_forwards": "request",
}

# Other JSONB columns that also carry dates and roll with the entity.
EXTRA_JSON_COLUMNS: Final[dict[str, tuple[str, ...]]] = {
    "curves": ("points",),
}

# Tables with a ``reference_date`` DATE column set to the new anchor.
REFERENCE_DATE_TABLES: Final[frozenset[str]] = frozenset({"curves"})

# (start key, end key) pairs whose month tenor is preserved.
_TENOR_PAIRS: Final[tuple[tuple[str, str], ...]] = (
    ("effective_date", "termination_date"),
    ("effectiveDate", "terminationDate"),
    ("start_date", "maturity_date"),
    ("startDate", "maturityDate"),
    ("issue_date", "maturity_date"),
    ("issueDate", "maturityDate"),
    ("issueDate", "terminationDate"),
    ("exercise_date", "expiry_date"),
)

_FIXINGS_KEYS: Final[frozenset[str]] = frozenset({"fixings"})

# Market-data dates: pinned to the new anchor (see the module docstring).
_PIN_TO_ANCHOR_KEYS: Final[frozenset[str]] = frozenset({"reference_date", "as_of_date", "as_of"})

_ISO_DATE: Final[re.Pattern[str]] = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def marker(anchor: date) -> dict[str, str]:
    """The marker value stored under :data:`SEED_MARKER_KEY`."""

    return {"set": DEMO_SET, "anchor": anchor.isoformat()}


def read_marker(container: Mapping[str, Any] | None) -> date | None:
    """Return the marker's anchor date, or ``None`` when unmarked / malformed."""

    if not isinstance(container, Mapping):
        return None
    raw = container.get(SEED_MARKER_KEY)
    if not isinstance(raw, Mapping):
        return None
    anchor = raw.get("anchor")
    if not isinstance(anchor, str) or not _ISO_DATE.match(anchor):
        return None
    try:
        return date.fromisoformat(anchor)
    except ValueError:
        return None


def add_months(value: date, months: int) -> date:
    """``value + months`` with the day clamped to the target month's length."""

    total = value.year * 12 + (value.month - 1) + months
    year, month0 = divmod(total, 12)
    month = month0 + 1
    day = min(value.day, calendar.monthrange(year, month)[1])
    return date(year, month, day)


def _exact_month_tenor(start: date, end: date) -> int | None:
    """``k`` when ``end == add_months(start, k)`` (k > 0), else ``None``."""

    months = (end.year - start.year) * 12 + (end.month - start.month)
    if months > 0 and add_months(start, months) == end:
        return months
    return None


def _parse(value: Any) -> date | None:  # noqa: ANN401 -- JSON leaf
    if isinstance(value, str) and _ISO_DATE.match(value):
        try:
            return date.fromisoformat(value)
        except ValueError:
            return None
    return None


def _shift_tree(
    node: Any,  # noqa: ANN401 -- JSON tree
    delta_days: int,
    month_shift: int,
    *,
    in_fixings: bool,
    new_anchor: date,
) -> Any:  # noqa: ANN401 -- JSON tree
    if isinstance(node, Mapping):
        out: dict[str, Any] = {}
        for key, value in node.items():
            if key in _PIN_TO_ANCHOR_KEYS and not in_fixings and _parse(value) is not None:
                out[key] = new_anchor.isoformat()
                continue
            out[key] = _shift_tree(
                value,
                delta_days,
                month_shift,
                in_fixings=in_fixings or key in _FIXINGS_KEYS,
                new_anchor=new_anchor,
            )
        for start_key, end_key in _TENOR_PAIRS:
            old_start = _parse(node.get(start_key))
            old_end = _parse(node.get(end_key))
            new_start = _parse(out.get(start_key))
            if old_start is None or old_end is None or new_start is None:
                continue
            months = _exact_month_tenor(old_start, old_end)
            if months is not None:
                out[end_key] = add_months(new_start, months).isoformat()
        return out
    if isinstance(node, list):
        return [
            _shift_tree(item, delta_days, month_shift, in_fixings=in_fixings, new_anchor=new_anchor)
            for item in node
        ]
    parsed = _parse(node)
    if parsed is None:
        return node
    if in_fixings:
        return add_months(parsed, month_shift).isoformat()
    return date.fromordinal(parsed.toordinal() + delta_days).isoformat()


def roll_json(node: Any, old_anchor: date, new_anchor: date) -> Any:  # noqa: ANN401
    """Shift every ISO date in ``node`` from ``old_anchor`` to ``new_anchor``.

    Pure; returns a new tree. The marker (if present) is shifted like any other
    date, so a marked container ends up anchored at ``new_anchor``.
    """

    delta_days = new_anchor.toordinal() - old_anchor.toordinal()
    month_shift = (new_anchor.year * 12 + new_anchor.month) - (
        old_anchor.year * 12 + old_anchor.month
    )
    return _shift_tree(node, delta_days, month_shift, in_fixings=False, new_anchor=new_anchor)


def roll_entity_json(container: Mapping[str, Any], new_anchor: date) -> dict[str, Any] | None:
    """Roll a MARKED container to ``new_anchor``; ``None`` if unmarked or already there."""

    old_anchor = read_marker(container)
    if old_anchor is None or old_anchor == new_anchor:
        return None
    rolled = roll_json(container, old_anchor, new_anchor)
    assert isinstance(rolled, dict)  # nosec B101 - a Mapping rolls to a dict
    rolled[SEED_MARKER_KEY] = {**dict(container[SEED_MARKER_KEY]), **marker(new_anchor)}
    return rolled


__all__ = [
    "DEMO_SET",
    "EXTRA_JSON_COLUMNS",
    "MARKER_COLUMNS",
    "REFERENCE_DATE_TABLES",
    "SEED_MARKER_KEY",
    "add_months",
    "marker",
    "read_marker",
    "roll_entity_json",
    "roll_json",
]
