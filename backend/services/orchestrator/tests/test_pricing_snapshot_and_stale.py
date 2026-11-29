"""Snapshot pins are checked against ``as_of``; stale quotes are named in the error."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, date, datetime

import pytest

from quantra_orchestrator.pricing._snapshots import (
    SnapshotAsOfMismatchError,
    annotate_stale_quotes,
    check_snapshot_as_of,
)
from quantra_orchestrator.pricing.swap_ir.errors import SwapIrQuoteResolutionFailedError


def test_snapshot_on_its_own_date_passes() -> None:
    row = {"id": "s1", "name": "close", "as_of": date(2026, 11, 13)}
    check_snapshot_as_of(row, as_of=date(2026, 11, 13), product="swaps_ir")


def test_snapshot_on_another_date_is_refused() -> None:
    row = {"id": "s1", "name": "close", "as_of": date(2026, 11, 13)}
    with pytest.raises(SnapshotAsOfMismatchError) as caught:
        check_snapshot_as_of(row, as_of=date(2026, 11, 16), product="swaps_ir")
    exc = caught.value
    assert exc.status_code == 422
    assert exc.code == "pricing_as_of_mismatch"
    assert "2026-11-13" in str(exc.detail)
    assert exc.details is not None
    assert exc.details[0]["entity"] == "snapshot"
    assert exc.details[0]["reference_date"] == "2026-11-13"
    assert exc.details[0]["as_of"] == "2026-11-16"


def test_snapshot_without_date_is_not_checked() -> None:
    check_snapshot_as_of({"id": "s", "name": "n"}, as_of=date(2026, 1, 2), product="cds")


@dataclass
class _Result:
    canonical_id: str
    stale_resolved_as_of: datetime | None


def test_stale_quotes_are_named() -> None:
    exc = SwapIrQuoteResolutionFailedError(missing_canonical_ids=["A", "B"], as_of="2026-11-16")
    results = [
        _Result("A", datetime(2026, 9, 1, tzinfo=UTC)),
        _Result("B", None),
    ]
    out = annotate_stale_quotes(exc, results, ["A", "B"])
    assert out is exc
    assert "A (latest value 2026-09-01)" in str(exc.detail)
    assert exc.details is not None
    by_id = {d["canonical_id"]: d for d in exc.details}
    assert by_id["A"]["reason"] == "stale"
    assert by_id["A"]["latest_as_of"] == "2026-09-01"
    assert "reason" not in by_id["B"]
    assert exc.code == "swap_ir_quote_resolution_failed"


def test_no_stale_quotes_leaves_the_error_unchanged() -> None:
    exc = SwapIrQuoteResolutionFailedError(missing_canonical_ids=["A"], as_of="2026-11-16")
    before = exc.detail
    annotate_stale_quotes(exc, [_Result("A", None)], ["A"])
    assert exc.detail == before
