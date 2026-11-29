"""Tiny helpers used across the MD route modules."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

#: Provenance tags of values a user typed or uploaded (``POST /v1/market-data/import``).
USER_SOURCES: frozenset[str] = frozenset({"manual", "csv"})


def source_label(source: str | None, meta: Any) -> str | None:  # noqa: ANN401 -- a JSON column
    """The human label of where a value comes from.

    ``meta.source_label`` when the importer kept one (a user value labelled at
    import, e.g. ``"synthetic"``); else the feed's own source tag for a value a
    connector ingested (``boe_ois``, ``treasury``, ...); else ``None`` (a user
    value with no label). Nothing is invented.
    """

    if isinstance(meta, dict):
        label = meta.get("source_label")
        if isinstance(label, str) and label.strip():
            return label.strip()
    if source and source not in USER_SOURCES:
        return source
    return None


def iso(value: Any) -> str:  # noqa: ANN401 — callers pass arbitrary DB row values
    """Format a value as an ISO-8601 string.

    Matches the legacy ``_iso`` helper byte-for-byte: aware datetimes are
    converted to UTC; everything else falls through to ``str()``.
    """

    if isinstance(value, datetime):
        return value.astimezone(UTC).isoformat()
    return str(value)


def as_utc(value: datetime) -> datetime:
    """``value`` as an aware UTC datetime; a naive value is taken as UTC.

    ``datetime.astimezone`` would read a naive value in the server's local
    zone, so the same request could resolve a different day on a server not
    running in UTC.
    """

    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def downsample_rows[T](rows: list[T], max_points: int | None) -> list[T]:
    """Evenly sample ``rows`` to at most ``max_points``, preserving endpoints.

    Sampling is deterministic and
    stable: indices are computed by linear interpolation, the first and last
    rows are always included, and duplicates from rounding are dropped.
    """

    if not max_points or max_points <= 0 or len(rows) <= max_points:
        return rows
    if max_points == 1:
        return [rows[-1]]

    last_index = len(rows) - 1
    step = last_index / float(max_points - 1)
    sampled: list[T] = []
    used: set[int] = set()
    for i in range(max_points):
        idx = round(i * step)
        idx = max(0, min(last_index, idx))
        if idx in used:
            continue
        used.add(idx)
        sampled.append(rows[idx])
    if sampled[0] is not rows[0]:
        sampled[0] = rows[0]
    if sampled[-1] is not rows[-1]:
        sampled[-1] = rows[-1]
    return sampled
